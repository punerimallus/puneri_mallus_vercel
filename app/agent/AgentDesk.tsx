"use client";
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createBrowserClient } from '@supabase/ssr';
import {
  Store, Loader2, Minus, Plus, IndianRupee, CheckCircle2, AlertTriangle,
  Ticket, RefreshCw, User, Mail, Phone,
} from 'lucide-react';
import { onSale, sortForSale } from '@/lib/events/catalogue';
import { publiclyListed } from '@/lib/payments/comp';
import { seatsLeft } from '@/lib/payments/seats';
import { salesStatus } from '@/lib/events/sales';
// The SERVER's own validator, imported rather than reimplemented: the hint under the WhatsApp
// field has to agree with what actually gets sent, and a second copy of the rule would drift.
import { normalizeWhatsAppNumber } from '@/lib/whatsapp';

/**
 * The agent desk.
 *
 * A volunteer picks the event, picks passes, types who they are for, and pays. The attendee
 * hands over cash; the volunteer pays online; the passes are emailed to the attendee.
 *
 * ON STAYING IN SYNC WITH THE BOX OFFICE
 *
 * Everything priced or shown here comes from the same places the public booking page reads:
 * event_ticket_categories for the passes, publiclyListed/onSale/sortForSale for what is
 * sellable and in what order, seatsLeft for availability, salesStatus for whether the show is
 * still open. Nothing about a category is duplicated, hardcoded or cached here, so a price
 * changed in the admin screen is live on this desk on the next load, exactly as it is for the
 * public.
 *
 * And the total cannot drift from what is charged, which is the part that matters when somebody
 * is taking cash. An agent sale has no member discount, no loyalty points and no coupon, so the
 * price IS the sum of price x quantity -- there is no discount logic here that could disagree
 * with the server's. The server re-prices the cart from the database anyway and charges that;
 * this screen only ever shows the same arithmetic.
 */

interface EventOption {
  _id: string;
  title: string;
  date?: string;
  time?: string;
}

interface Category {
  id: string;
  name: string;
  price: number | null;
  capacity?: number | null;
  sold?: number | null;
  released?: number | null;
  active?: boolean | null;
  comp_only?: boolean | null;
}

interface AgentSale {
  orderId: string;
  attendeeName: string | null;
  attendeeEmail: string | null;
  passes: number;
  amount: number;
  status: string;
  createdAt: string | null;
}

const rupees = (n: number) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const FIELD = 'w-full bg-black/40 border border-white/10 p-4 rounded-2xl outline-none focus:border-brandRed transition-colors font-medium text-[15px] placeholder:text-zinc-600 text-white';
const LABEL = 'flex items-center gap-2 text-[10px] font-black uppercase tracking-widest text-zinc-500 ml-1 mb-2';

/**
 * Where Razorpay sends its own payment receipt for an agent sale.
 *
 * Not the volunteer's address, for two reasons. A volunteer who signed in by phone is known as
 * `<phone>@punerimallus.com`, which is an identifier and not a mailbox, so every receipt would
 * bounce. And more usefully, pointing every agent's receipts at one inbox gives the organisers a
 * single place to reconcile what volunteers paid, instead of the record living in the personal
 * mail of whoever happened to be on the desk.
 *
 * This is the GATEWAY receipt only. The passes themselves go to the attendee's own address and
 * WhatsApp number, which the server takes from what the volunteer typed below.
 */
const AGENT_RECEIPT_EMAIL = 'punerimallus1@gmail.com';

export default function AgentDesk({
  email, scopeLabel, lockedEventId,
}: { email: string; scopeLabel: string; lockedEventId: string | null }) {
  const supabase = useMemo(
    () => createBrowserClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    ),
    [],
  );

  const [events, setEvents] = useState<EventOption[]>([]);
  const [eventId, setEventId] = useState<string>(lockedEventId ?? '');
  const [categories, setCategories] = useState<Category[]>([]);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [name, setName] = useState('');
  const [buyerEmail, setBuyerEmail] = useState('');
  const [phone, setPhone] = useState('');

  const [loading, setLoading] = useState(true);
  const [loadingCats, setLoadingCats] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const [sales, setSales] = useState<AgentSale[]>([]);

  const event = events.find((e) => e._id === eventId) ?? null;
  const salesClosed = !!event && salesStatus(event.date, event.time) === 'CLOSED';

  /** This agent's own sales, for reconciling the cash in their pocket at the end of the night. */
  const loadSales = useCallback(async () => {
    try {
      const res = await fetch('/api/agent/sales');
      if (!res.ok) return;
      const data = await res.json();
      setSales(Array.isArray(data?.sales) ? data.sales : []);
    } catch {
      /* The desk still sells without the history. */
    }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/events');
        const list = await res.json();
        const all: EventOption[] = Array.isArray(list) ? list : [];
        // An event-scoped agent sees only their event, so there is nothing to pick wrong.
        const mine = lockedEventId ? all.filter((e) => e._id === lockedEventId) : all;
        setEvents(mine);
        if (!eventId && mine.length === 1) setEventId(mine[0]._id);
      } catch {
        setNotice({ kind: 'bad', text: 'Could not load the events. Check the connection and refresh.' });
      } finally {
        setLoading(false);
      }
    })();
    loadSales();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lockedEventId, loadSales]);

  // The passes, read exactly as the public booking page reads them.
  useEffect(() => {
    if (!eventId) { setCategories([]); return; }
    let cancelled = false;
    setLoadingCats(true);
    (async () => {
      const { data } = await supabase.from('event_ticket_categories').select('*').eq('event_id', eventId);
      if (cancelled) return;
      // comp_only passes are filtered in JS, not in the query: on a database without the
      // access-pass migration the column does not exist and a .eq() would fail the whole read.
      setCategories(data ? (sortForSale((data as Category[]).filter(publiclyListed)) as Category[]) : []);
      setCart({});
      setLoadingCats(false);
    })();
    return () => { cancelled = true; };
  }, [eventId, supabase]);

  /** Will the number they typed actually receive the passes? Mirrors the server exactly. */
  const waLooksValid = useMemo(() => !!normalizeWhatsAppNumber(phone), [phone]);

  const total = useMemo(
    () => categories.reduce((sum, c) => sum + (Number(c.price) || 0) * (cart[c.id] || 0), 0),
    [categories, cart],
  );
  const passCount = useMemo(() => Object.values(cart).reduce((n, q) => n + q, 0), [cart]);

  const bump = (cat: Category, delta: number) => {
    if (!onSale(cat)) return;
    const left = seatsLeft(cat) ?? Number.MAX_SAFE_INTEGER;
    setCart((prev) => {
      const next = Math.max(0, Math.min(left, (prev[cat.id] || 0) + delta));
      const copy = { ...prev };
      if (next === 0) delete copy[cat.id]; else copy[cat.id] = next;
      return copy;
    });
  };

  const reset = () => {
    setCart({});
    setName('');
    setBuyerEmail('');
    setPhone('');
  };

  const sell = async () => {
    if (processing) return;
    if (!eventId || passCount === 0) {
      setNotice({ kind: 'bad', text: 'Pick at least one pass first.' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail.trim())) {
      setNotice({ kind: 'bad', text: "Enter the attendee's email — their passes are sent there." });
      return;
    }
    if (!name.trim()) {
      setNotice({ kind: 'bad', text: "Enter the attendee's name — it goes in their message and on your sales list." });
      return;
    }
    if (typeof window === 'undefined' || !(window as unknown as { Razorpay?: unknown }).Razorpay) {
      setNotice({ kind: 'bad', text: 'The payment window has not loaded yet. Wait a moment and try again.' });
      return;
    }

    setProcessing(true);
    setNotice(null);
    try {
      const res = await fetch('/api/razorpay/order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentType: 'EVENT_TICKET',
          eventId,
          cart,
          // The server checks this account really is on the agent list for THIS event, and
          // prices the cart as a stranger's purchase: no member discount, no points, no coupon,
          // and no referral commission from any QR this volunteer once scanned themselves.
          agentSale: { name: name.trim(), email: buyerEmail.trim(), phone: phone.trim() },
        }),
      });
      const order = await res.json();
      if (!res.ok) throw new Error(order.error || 'Could not start the payment.');

      let handled = false;
      const rzp = new (window as unknown as { Razorpay: new (o: unknown) => { open: () => void } }).Razorpay({
        key: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
        amount: order.amount,
        currency: 'INR',
        name: 'PUNERI MALLUS',
        description: `${passCount} pass${passCount > 1 ? 'es' : ''} — ${event?.title ?? 'Event'}`,
        order_id: order.id,
        theme: { color: '#FF0000' },
        // The gateway receipt goes to the organisers' inbox, not the volunteer's. The PASSES go
        // to the attendee, by email and WhatsApp, from what was typed below.
        prefill: { email: AGENT_RECEIPT_EMAIL },
        handler: async (response: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => {
          handled = true;
          try {
            const verify = await fetch('/api/tickets/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
              }),
            });
            const data = await verify.json();
            if (data.success) {
              setNotice({
                kind: 'ok',
                text: `Sold. ${passCount} pass${passCount > 1 ? 'es' : ''} sent to ${buyerEmail.trim()}`
                  + (waLooksValid ? ' and their WhatsApp.' : '.'),
              });
              reset();
            } else {
              // The money is taken and the webhook will finish the job. Saying "failed" here
              // would send a volunteer to collect a second payment for a pass already sold.
              setNotice({
                kind: 'bad',
                text: 'Payment taken, but the passes are still being issued. Do not charge again — check the list below in a minute.',
              });
            }
          } catch {
            setNotice({
              kind: 'bad',
              text: 'Payment taken but we could not confirm it here. Do not charge again — check the list below in a minute.',
            });
          }
          setProcessing(false);
          loadSales();
        },
        modal: {
          ondismiss: () => {
            setProcessing(false);
            if (!handled) {
              // Hand the seats straight back rather than letting the hold run down: during a
              // busy evening that stock matters, and the attendee is standing right there.
              fetch('/api/razorpay/cancel', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ orderId: order.id }),
                keepalive: true,
              }).catch(() => undefined);
            }
          },
        },
      });
      rzp.open();
    } catch (e) {
      setNotice({ kind: 'bad', text: e instanceof Error ? e.message : 'Could not start the payment.' });
      setProcessing(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="animate-spin text-brandRed" size={32} />
      </div>
    );
  }

  const takenToday = sales
    .filter((s) => s.createdAt && new Date(s.createdAt).toDateString() === new Date().toDateString())
    .reduce((n, s) => n + (Number(s.amount) || 0), 0);

  return (
    <div className="min-h-screen px-5 py-10 sm:px-8">
      <div className="max-w-xl mx-auto space-y-8">

        <header className="text-center space-y-2">
          <Store size={44} className="text-brandRed mx-auto" />
          <h1 className="text-2xl font-black uppercase italic tracking-tighter">Agent desk</h1>
          <p className="text-[10px] font-black uppercase tracking-[0.25em] text-zinc-600">
            {email} &middot; {scopeLabel}
          </p>
        </header>

        {notice && (
          <div className={`flex items-start gap-3 rounded-2xl border p-4 ${
            notice.kind === 'ok'
              ? 'border-emerald-500/30 bg-emerald-500/10'
              : 'border-brandRed/30 bg-brandRed/10'}`}
          >
            {notice.kind === 'ok'
              ? <CheckCircle2 size={18} className="text-emerald-400 shrink-0 mt-0.5" />
              : <AlertTriangle size={18} className="text-brandRed shrink-0 mt-0.5" />}
            <p className={`text-sm font-bold leading-relaxed ${notice.kind === 'ok' ? 'text-emerald-300' : 'text-brandRed'}`}>
              {notice.text}
            </p>
          </div>
        )}

        {/* --- the event ------------------------------------------------------------------ */}
        {events.length === 0 ? (
          <div className="rounded-3xl border border-white/10 bg-zinc-950 p-6 text-center">
            <p className="text-sm font-bold uppercase tracking-widest text-zinc-600">
              No events are open for booking right now.
            </p>
          </div>
        ) : (
          <div>
            <label className={LABEL}><Ticket size={12} /> Event</label>
            <select
              className={FIELD}
              value={eventId}
              onChange={(e) => setEventId(e.target.value)}
              disabled={!!lockedEventId && events.length === 1}
            >
              <option value="">Choose an event</option>
              {events.map((e) => (
                <option key={e._id} value={e._id}>{e.title}</option>
              ))}
            </select>
          </div>
        )}

        {salesClosed && (
          <div className="rounded-2xl border border-brandRed/30 bg-brandRed/10 p-4 text-center">
            <p className="text-xs font-black uppercase tracking-widest text-brandRed">
              Sales for this event have closed
            </p>
          </div>
        )}

        {/* --- the passes ----------------------------------------------------------------- */}
        {eventId && !salesClosed && (
          loadingCats ? (
            <div className="flex justify-center py-8"><Loader2 className="animate-spin text-brandRed" size={24} /></div>
          ) : categories.length === 0 ? (
            <p className="text-center text-sm font-bold uppercase tracking-widest text-zinc-600">
              This event has no passes set up.
            </p>
          ) : (
            <div className="space-y-3">
              {categories.map((cat) => {
                const live = onSale(cat);
                const left = seatsLeft(cat);
                const soldOut = live && left !== null && left <= 0;
                const qty = cart[cat.id] || 0;
                return (
                  <div
                    key={cat.id}
                    className={`rounded-2xl border p-4 flex items-center gap-4 ${
                      qty > 0 ? 'border-brandRed/40 bg-brandRed/5' : 'border-white/10 bg-zinc-950'}`}
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-black uppercase tracking-wide text-white truncate">{cat.name}</p>
                      <p className="text-xs font-bold text-zinc-400 mt-0.5">{rupees(Number(cat.price) || 0)}</p>
                      {!live && (
                        <p className="text-[10px] font-black uppercase tracking-widest text-amber-400 mt-1">Not on sale yet</p>
                      )}
                      {soldOut && (
                        <p className="text-[10px] font-black uppercase tracking-widest text-zinc-600 mt-1">Sold out</p>
                      )}
                      {live && !soldOut && left !== null && left <= 20 && (
                        <p className="text-[10px] font-black uppercase tracking-widest text-zinc-500 mt-1">{left} left</p>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        aria-label={`One fewer ${cat.name}`}
                        onClick={() => bump(cat, -1)}
                        disabled={qty === 0}
                        className="w-10 h-10 rounded-xl bg-white/5 border border-white/10 flex items-center justify-center text-white disabled:opacity-30 active:scale-95 transition"
                      >
                        <Minus size={16} />
                      </button>
                      <span className="w-8 text-center text-lg font-black text-white">{qty}</span>
                      <button
                        type="button"
                        aria-label={`One more ${cat.name}`}
                        onClick={() => bump(cat, 1)}
                        disabled={!live || soldOut}
                        className="w-10 h-10 rounded-xl bg-white/5 border border-white/10 flex items-center justify-center text-white disabled:opacity-30 active:scale-95 transition"
                      >
                        <Plus size={16} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        )}

        {/* --- who it is for -------------------------------------------------------------- */}
        {passCount > 0 && (
          <div className="space-y-4 rounded-3xl border border-white/10 bg-zinc-950 p-5">
            <p className="text-[10px] font-black uppercase tracking-widest text-zinc-500">Who are these for?</p>

            <div>
              <label className={LABEL}><Mail size={12} /> Their email (passes go here)</label>
              <input
                className={FIELD}
                type="email"
                inputMode="email"
                autoComplete="off"
                placeholder="anjali@example.com"
                value={buyerEmail}
                onChange={(e) => setBuyerEmail(e.target.value)}
              />
            </div>

            <div>
              <label className={LABEL}><User size={12} /> Their name</label>
              <input
                className={FIELD}
                placeholder="Anjali Menon"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div>
              <label className={LABEL}><Phone size={12} /> Their WhatsApp number</label>
              <input
                className={FIELD}
                inputMode="tel"
                placeholder="98765 43210"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
              />
              <p className="text-[10px] text-zinc-600 mt-2 ml-1 leading-relaxed">
                {waLooksValid
                  ? 'Passes will also be sent here on WhatsApp.'
                  : 'Optional. An Indian mobile gets the passes on WhatsApp too; anything else is skipped.'}
              </p>
            </div>

            <p className="text-[11px] text-zinc-600 leading-relaxed">
              Collect {rupees(total)} from them, then pay here yourself — the sale is recorded
              against you.
            </p>
          </div>
        )}

        {/* --- pay ------------------------------------------------------------------------ */}
        {passCount > 0 && !salesClosed && (
          <div className="sticky bottom-4 space-y-3">
            <button
              type="button"
              onClick={sell}
              disabled={processing || !buyerEmail.trim() || !name.trim()}
              className="w-full bg-brandRed text-white py-5 rounded-2xl font-black uppercase tracking-widest text-xs active:scale-95 transition-all flex items-center justify-center gap-2 shadow-[0_0_30px_rgba(255,0,0,0.3)] disabled:opacity-60"
            >
              {processing
                ? <><Loader2 size={15} className="animate-spin" /> Taking payment</>
                : <><IndianRupee size={15} /> Pay {rupees(total)} for {passCount} pass{passCount > 1 ? 'es' : ''}</>}
            </button>
          </div>
        )}

        {/* --- what this agent has sold ---------------------------------------------------- */}
        <section className="pt-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-[10px] font-black uppercase tracking-widest text-zinc-500">
              Your sales {takenToday > 0 && <span className="text-zinc-400">&middot; {rupees(takenToday)} today</span>}
            </h2>
            <button
              type="button"
              onClick={loadSales}
              aria-label="Refresh your sales"
              className="text-zinc-600 hover:text-white transition-colors"
            >
              <RefreshCw size={14} />
            </button>
          </div>

          {sales.length === 0 ? (
            <p className="text-[11px] text-zinc-700 uppercase tracking-widest font-bold">Nothing sold yet.</p>
          ) : (
            <div className="space-y-2">
              {sales.map((s) => (
                <div key={s.orderId} className="rounded-2xl border border-white/10 bg-zinc-950 p-3.5 flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-bold text-white truncate">
                      {s.attendeeName || s.attendeeEmail || 'Walk-up'}
                    </p>
                    <p className="text-[10px] font-bold uppercase tracking-widest text-zinc-600 mt-0.5">
                      {s.passes} pass{s.passes > 1 ? 'es' : ''}
                      {s.createdAt && ` · ${new Date(s.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}`}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-black text-white">{rupees(s.amount)}</p>
                    <p className={`text-[9px] font-black uppercase tracking-widest mt-0.5 ${
                      s.status === 'FULFILLED' ? 'text-emerald-500' : 'text-amber-400'}`}
                    >
                      {s.status === 'FULFILLED' ? 'Issued' : 'Pending'}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
