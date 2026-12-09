import { NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import clientPromise from '@/lib/mongodb';
import { checkAdminAccess } from '@/lib/admin';
import { supabaseAdmin, baseUrl } from '@/lib/payments/server';
import { PaymentInputError } from '@/lib/payments/types';
import { claimCounts } from '@/lib/referrals/server';
import {
  cleanPercent,
  isValidCode,
  normalizeCode,
  referralUrl,
  rollUp,
  earningFor,
  MAX_COMMISSION_PERCENT,
  type ReferralLink,
  type ReferralPartner,
  type ReferredOrder,
} from '@/lib/referrals/core';

export const dynamic = 'force-dynamic';

/**
 * Referral QR codes and what they have earned.
 *
 *   GET                                   businesses, QRs, the payout report
 *   POST   { kind: 'partner', ... }       add a business
 *   POST   { kind: 'link', ... }          mint a QR for a business at an event
 *   POST   { kind: 'payout', ... }        record money actually sent
 *   PATCH  { kind, id, ...fields }        edit, or switch off with { active: false }
 *   DELETE { kind, id }                   only while nothing has been earned through it
 *
 * The earnings are DERIVED on every request from payment_orders, never stored. payment_orders
 * already knows what was fulfilled, what was refunded and how much came back; a second ledger
 * would have to be kept in step with all three, and the day it drifted we would be paying a
 * business for tickets that were refunded.
 */

/**
 * Ceilings on the report's two unbounded reads.
 *
 * Only referred orders are fetched, so at a few hundred sales an event this is years away. It
 * is here so that the day it is reached, the screen admits the figures are partial instead of
 * silently reporting a smaller debt than is owed.
 */
const ORDER_LIMIT = 5000;
const ITEM_LIMIT = 10000;

const guard = async () => {
  const { isAdmin, user } = await checkAdminAccess();
  if (!user) return NextResponse.json({ error: 'Please log in.' }, { status: 401 });
  if (!isAdmin) return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });
  return { email: user.email ?? null };
};

const fail = (e: unknown) => {
  if (e instanceof PaymentInputError) return NextResponse.json({ error: e.message }, { status: e.status });
  // A missing table is the one error worth naming precisely: it means the migration has not
  // been run, and the admin can act on that sentence without reading the server logs.
  const message = e instanceof Error ? e.message : String(e);
  if (/referral_(partners|links|payouts|payout_items|claims)|record_referral_scan|referral_claim_counts/.test(message)) {
    return NextResponse.json(
      { error: 'The referrals migration has not been run yet: supabase/migrations/20261207_referrals.sql' },
      { status: 503 },
    );
  }
  console.error('[referrals-admin]', e);
  return NextResponse.json({ error: 'Something went wrong. Nothing was changed.' }, { status: 500 });
};

const must = async <T,>(p: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> => {
  const { data, error } = await p;
  if (error) throw new Error(error.message);
  return data;
};

const text = (v: unknown, max: number): string | null => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return s.length > 0 ? s : null;
};

/** Event titles, so the report says "Job Kurian Live" and not a 24-character ObjectId. */
async function eventTitles(ids: string[]): Promise<Record<string, string>> {
  const valid = [...new Set(ids.filter((id) => ObjectId.isValid(id)))];
  if (valid.length === 0) return {};
  try {
    const client = await clientPromise;
    const docs = await client
      .db('punerimallus')
      .collection('events')
      .find({ _id: { $in: valid.map((id) => new ObjectId(id)) } })
      .project({ title: 1, date: 1 })
      .toArray();
    const out: Record<string, string> = {};
    for (const d of docs) out[String(d._id)] = String(d.title ?? 'Untitled event');
    return out;
  } catch (e) {
    // The report is still useful with ids in place of names; it is not worth a 500.
    console.error('[referrals-admin] EVENT_TITLES_FAILED', e);
    return {};
  }
}

export async function GET() {
  const who = await guard();
  if (who instanceof NextResponse) return who;

  try {
    const db = supabaseAdmin();

    const partners = await must(
      db.from('referral_partners').select('*').order('business_name', { ascending: true }).limit(500),
    ) as ReferralPartner[];

    const links = await must(
      db
        .from('referral_links')
        .select('id, partner_id, code, event_id, commission_percent, active, scans, last_scan_at, label, created_at')
        .order('created_at', { ascending: false })
        .limit(500),
    ) as ReferralLink[];

    // Only orders that actually carry a referral. The partial index on referral_link_id makes
    // this cheap even once there are tens of thousands of ordinary sales.
    const orders = await must(
      db
        .from('payment_orders')
        .select('razorpay_order_id, status, payment_type, event_id, booking_id, receipt_email, cart, amount_paise, refunded_amount_paise, referral_link_id, referral_code, referral_percent, referral_base, created_at')
        .not('referral_link_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(ORDER_LIMIT),
    ) as ReferredOrder[];

    const payouts = await must(
      db.from('referral_payouts').select('*').order('paid_at', { ascending: false }).limit(500),
    ) as { id: string; partner_id: string; amount: number; paid_at: string; method?: string | null; reference?: string | null; note?: string | null }[];

    const items = await must(
      db.from('referral_payout_items').select('payout_id, razorpay_order_id, commission').limit(ITEM_LIMIT),
    ) as { payout_id: string; razorpay_order_id: string; commission: number }[];

    // Order id -> what a payout actually paid against it, as frozen on the payout line. The
    // amount matters, not just the fact of settlement: a ticket refunded after payout still
    // cost us that commission, and recomputing it would report zero.
    const settled = new Map(items.map((i) => [String(i.razorpay_order_id), Number(i.commission) || 0]));
    const titles = await eventTitles(links.map((l) => String(l.event_id)));

    // How many scans turned into an account we can attribute across devices. Informational, so
    // it returns an empty map rather than throwing: the money columns do not read it, and a
    // report that refused to load over a missing funnel figure would be a poor trade.
    const signups = await claimCounts();

    const report = rollUp(orders, links, partners, settled, signups).map((row) => ({
      ...row,
      eventTitle: row.eventId ? (titles[row.eventId] ?? row.eventId) : null,
      qrUrl: row.code ? referralUrl(row.code, baseUrl()) : null,
    }));

    // The individual sales, so an admin can answer "which booking was that" rather than only
    // seeing a total they have to take on trust.
    const sales = orders.map((o) => {
      const e = earningFor(o);
      return {
        orderId: o.razorpay_order_id,
        bookingId: o.booking_id ?? null,
        email: o.receipt_email ?? null,
        code: o.referral_code ?? null,
        linkId: o.referral_link_id ?? null,
        createdAt: o.created_at ?? null,
        state: e.state,
        tickets: e.tickets,
        base: e.base,
        percent: e.percent,
        commission: e.commission,
        settled: settled.has(String(o.razorpay_order_id)),
        settledAmount: settled.get(String(o.razorpay_order_id)) ?? 0,
      };
    });

    // A report that quietly stopped at its own limit would understate what a business is owed,
    // and nothing on the screen would say so. Say so.
    const truncated = orders.length >= ORDER_LIMIT || items.length >= ITEM_LIMIT;
    if (truncated) {
      console.error('[referrals-admin] REPORT_TRUNCATED', { orders: orders.length, items: items.length });
    }

    return NextResponse.json({
      ready: true,
      truncated,
      partners,
      links: links.map((l) => ({
        ...l,
        eventTitle: titles[String(l.event_id)] ?? String(l.event_id),
        qrUrl: referralUrl(String(l.code), baseUrl()),
      })),
      report,
      sales,
      payouts,
      payoutItems: items,
      maxPercent: MAX_COMMISSION_PERCENT,
    });
  } catch (e) {
    return fail(e);
  }
}

export async function POST(req: Request) {
  const who = await guard();
  if (who instanceof NextResponse) return who;

  try {
    const body = await req.json().catch(() => ({}));
    const db = supabaseAdmin();
    const kind = String(body?.kind ?? '');

    // --- a business ------------------------------------------------------------------------
    if (kind === 'partner') {
      const businessName = text(body.businessName, 120);
      if (!businessName || businessName.length < 2) {
        throw new PaymentInputError('Enter the business name.');
      }
      const row = await must(
        db
          .from('referral_partners')
          .insert({
            business_name: businessName,
            contact_name: text(body.contactName, 120),
            contact_phone: text(body.contactPhone, 40),
            contact_email: text(body.contactEmail, 160),
            payout_details: text(body.payoutDetails, 240),
            note: text(body.note, 400),
            active: body.active !== false,
            created_by: who.email,
          })
          .select()
          .single(),
      );
      return NextResponse.json({ partner: row });
    }

    // --- a QR ------------------------------------------------------------------------------
    if (kind === 'link') {
      const partnerId = String(body.partnerId ?? '').trim();
      if (!partnerId) throw new PaymentInputError('Choose which business this QR is for.');

      const eventId = String(body.eventId ?? '').trim();
      if (!eventId || !ObjectId.isValid(eventId)) throw new PaymentInputError('Choose the event this QR is for.');

      const code = normalizeCode(body.code);
      if (!isValidCode(code)) {
        throw new PaymentInputError('A code needs 3 to 24 letters or numbers, and may use - or _ inside.');
      }

      const percent = cleanPercent(body.commissionPercent);
      if (percent === null) {
        throw new PaymentInputError(`Enter a commission between 0 and ${MAX_COMMISSION_PERCENT}%.`);
      }

      try {
        const row = await must(
          db
            .from('referral_links')
            .insert({
              partner_id: partnerId,
              event_id: eventId,
              code,
              commission_percent: percent,
              label: text(body.label, 120),
              active: body.active !== false,
              created_by: who.email,
            })
            .select()
            .single(),
        );
        return NextResponse.json({ link: { ...row, qrUrl: referralUrl(code, baseUrl()) } });
      } catch (e) {
        // Both of these are things an admin does by accident and can fix from the form, so they
        // get a sentence rather than a 500.
        const m = e instanceof Error ? e.message : String(e);
        if (/referral_links_code_key|duplicate key.*code/i.test(m)) {
          throw new PaymentInputError(`The code ${code} is already in use. Pick another.`);
        }
        if (/referral_links_partner_event_unique/i.test(m)) {
          throw new PaymentInputError('That business already has a QR for this event. Edit the existing one instead.');
        }
        throw e;
      }
    }

    // --- money actually sent ---------------------------------------------------------------
    if (kind === 'payout') {
      const partnerId = String(body.partnerId ?? '').trim();
      if (!partnerId) throw new PaymentInputError('Choose which business was paid.');

      const amount = Math.round(Number(body.amount) * 100) / 100;
      if (!Number.isFinite(amount) || amount < 0) throw new PaymentInputError('Enter the amount that was paid.');

      const orderIds = Array.isArray(body.orderIds)
        ? [...new Set(body.orderIds.map((o: unknown) => String(o ?? '').trim()).filter(Boolean))]
        : [];
      if (orderIds.length === 0) {
        throw new PaymentInputError('Nothing to settle: this business has no unpaid earnings.');
      }

      // Everything is checked BEFORE the payout row is written. A refusal after the insert
      // would leave an orphan payout claiming money went out when nothing did, and the report
      // reads payouts as fact.
      //
      // Which QRs actually belong to the business being paid? The order ids arrive from the
      // browser, so without this a mistake (or a stale tab) could settle ANOTHER business's
      // sales under this payout — marking them paid when that business has had nothing.
      const ownLinks = await must(
        db.from('referral_links').select('id').eq('partner_id', partnerId),
      ) as { id: string }[];
      const ownLinkIds = new Set(ownLinks.map((l) => String(l.id)));

      // Recomputed here rather than taken from the request: the figure settled against each
      // order has to be the one the server believes, not one the browser sent.
      const orders = await must(
        db
          .from('payment_orders')
          .select('razorpay_order_id, status, payment_type, cart, amount_paise, refunded_amount_paise, referral_link_id, referral_code, referral_percent, referral_base')
          .in('razorpay_order_id', orderIds),
      ) as ReferredOrder[];

      const mine = orders.filter((o) => ownLinkIds.has(String(o.referral_link_id ?? '')));
      if (mine.length !== orders.length) {
        console.error('[referrals-admin] PAYOUT_FOREIGN_ORDERS', {
          partnerId,
          asked: orders.length,
          theirs: mine.length,
        });
        throw new PaymentInputError(
          'Some of those sales belong to a different business. Reload the page and try again.',
          409,
        );
      }

      const earning = mine
        .map((o) => ({ razorpay_order_id: o.razorpay_order_id, commission: earningFor(o).commission }))
        .filter((r) => r.commission > 0);

      if (earning.length === 0) {
        throw new PaymentInputError(
          'None of those sales have earned anything right now — they may have been refunded. Reload the page.',
          409,
        );
      }

      // Validated. Now the write.
      const payout = await must(
        db
          .from('referral_payouts')
          .insert({
            partner_id: partnerId,
            amount,
            method: text(body.method, 60),
            reference: text(body.reference, 120),
            note: text(body.note, 400),
            paid_by: who.email,
          })
          .select()
          .single(),
      ) as { id: string };

      const rows = earning.map((r) => ({ ...r, payout_id: payout.id }));

      {
        // razorpay_order_id is the primary key of referral_payout_items, so an order already
        // settled makes this throw rather than paying a business twice for the same ticket.
        try {
          await must(db.from('referral_payout_items').insert(rows).select('razorpay_order_id'));
        } catch (e) {
          const m = e instanceof Error ? e.message : String(e);
          if (/duplicate key|referral_payout_items_pkey/i.test(m)) {
            // A genuine race: two admins settling the same business at once, or a stale tab.
            // Nothing was settled, so the payout row is taken back out rather than left
            // claiming money went out — a phantom payout would understate what is still owed
            // and is exactly how a business ends up unpaid.
            await db.from('referral_payouts').delete().eq('id', payout.id);
            throw new PaymentInputError(
              'Some of those sales have already been paid out. Reload the page and try again.',
              409,
            );
          }
          // Same reasoning for anything else that went wrong: no items, so no payout.
          await db.from('referral_payouts').delete().eq('id', payout.id).then(() => undefined, () => undefined);
          throw e;
        }
      }

      return NextResponse.json({ payout, settled: rows.length });
    }

    throw new PaymentInputError('Unknown request.');
  } catch (e) {
    return fail(e);
  }
}

export async function PATCH(req: Request) {
  const who = await guard();
  if (who instanceof NextResponse) return who;

  try {
    const body = await req.json().catch(() => ({}));
    const db = supabaseAdmin();
    const kind = String(body?.kind ?? '');
    const id = String(body?.id ?? '').trim();
    if (!id) throw new PaymentInputError('Nothing to update.');

    if (kind === 'partner') {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.businessName !== undefined) {
        const name = text(body.businessName, 120);
        if (!name || name.length < 2) throw new PaymentInputError('Enter the business name.');
        patch.business_name = name;
      }
      if (body.contactName !== undefined) patch.contact_name = text(body.contactName, 120);
      if (body.contactPhone !== undefined) patch.contact_phone = text(body.contactPhone, 40);
      if (body.contactEmail !== undefined) patch.contact_email = text(body.contactEmail, 160);
      if (body.payoutDetails !== undefined) patch.payout_details = text(body.payoutDetails, 240);
      if (body.note !== undefined) patch.note = text(body.note, 400);
      if (body.active !== undefined) patch.active = body.active === true;

      const row = await must(db.from('referral_partners').update(patch).eq('id', id).select().single());
      return NextResponse.json({ partner: row });
    }

    if (kind === 'link') {
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

      if (body.commissionPercent !== undefined) {
        const percent = cleanPercent(body.commissionPercent);
        if (percent === null) throw new PaymentInputError(`Enter a commission between 0 and ${MAX_COMMISSION_PERCENT}%.`);
        // Only affects sales from here on. Orders already placed carry their own snapshot of
        // the rate, which is the whole reason referral_percent sits on payment_orders.
        patch.commission_percent = percent;
      }
      if (body.label !== undefined) patch.label = text(body.label, 120);
      if (body.active !== undefined) patch.active = body.active === true;

      // The code and the event are deliberately NOT editable. Both are printed on a QR that is
      // already on somebody's counter: changing either silently re-points a physical sticker,
      // or orphans it. Switch the QR off and mint a new one instead.
      const row = await must(db.from('referral_links').update(patch).eq('id', id).select().single());
      return NextResponse.json({ link: { ...row, qrUrl: referralUrl(String(row.code), baseUrl()) } });
    }

    throw new PaymentInputError('Unknown request.');
  } catch (e) {
    return fail(e);
  }
}

export async function DELETE(req: Request) {
  const who = await guard();
  if (who instanceof NextResponse) return who;

  try {
    const body = await req.json().catch(() => ({}));
    const db = supabaseAdmin();
    const kind = String(body?.kind ?? '');
    const id = String(body?.id ?? '').trim();
    if (!id) throw new PaymentInputError('Nothing to delete.');

    if (kind === 'link') {
      // A QR that has earned anything is history, not configuration. Deleting it would null
      // referral_link_id on its orders and quietly erase money we owe or have paid.
      const used = await must(
        db.from('payment_orders').select('razorpay_order_id').eq('referral_link_id', id).limit(1),
      ) as { razorpay_order_id: string }[];
      if (used.length > 0) {
        throw new PaymentInputError(
          'That QR has sales against it, so it cannot be deleted. Switch it off instead — the earnings stay on the report.',
          409,
        );
      }
      await must(db.from('referral_links').delete().eq('id', id).select('id'));
      return NextResponse.json({ ok: true });
    }

    if (kind === 'partner') {
      // referral_links cascades from the partner, which would take their sales' attribution
      // with it. Refuse while any QR of theirs has ever been used.
      const links = await must(
        db.from('referral_links').select('id').eq('partner_id', id),
      ) as { id: string }[];
      if (links.length > 0) {
        const used = await must(
          db
            .from('payment_orders')
            .select('razorpay_order_id')
            .in('referral_link_id', links.map((l) => l.id))
            .limit(1),
        ) as { razorpay_order_id: string }[];
        if (used.length > 0) {
          throw new PaymentInputError(
            'That business has sales against it, so it cannot be deleted. Switch it off instead.',
            409,
          );
        }
      }
      await must(db.from('referral_partners').delete().eq('id', id).select('id'));
      return NextResponse.json({ ok: true });
    }

    throw new PaymentInputError('Unknown request.');
  } catch (e) {
    return fail(e);
  }
}
