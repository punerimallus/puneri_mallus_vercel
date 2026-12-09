"use client";
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import QRCode from 'qrcode';
import {
  QrCode, Plus, Loader2, AlertTriangle, Download, Store, Percent, TrendingUp,
  ChevronLeft, Trash2, Power, Copy, Check, IndianRupee, ScanLine, Ticket,
  ChevronDown, ChevronUp, Users, Receipt,
} from 'lucide-react';
import TribeConfirm from '@/components/TribeConfirm';
import { suggestCode, MAX_COMMISSION_PERCENT } from '@/lib/referrals/core';

/**
 * Referral QR codes: give a business a QR, pay them a cut of what it sells.
 *
 * The screen is ordered the way the job is done: add the business, mint its QR for an event,
 * then read what it earned. The report is the point of the page — everything above it is setup
 * that happens once.
 */

interface Partner {
  id: string;
  business_name: string;
  contact_name?: string | null;
  contact_phone?: string | null;
  contact_email?: string | null;
  payout_details?: string | null;
  note?: string | null;
  active: boolean;
}

interface LinkRow {
  id: string;
  partner_id: string;
  code: string;
  event_id: string;
  eventTitle?: string;
  commission_percent: number;
  active: boolean;
  scans: number;
  last_scan_at?: string | null;
  label?: string | null;
  qrUrl: string;
}

interface ReportRow {
  linkId: string;
  partnerId: string;
  businessName: string;
  eventId: string | null;
  eventTitle?: string | null;
  code: string | null;
  percent: number;
  scans: number;
  signups: number;
  sales: number;
  tickets: number;
  grossBase: number;
  earned: number;
  pending: number;
  settled: number;
  outstanding: number;
  overpaid: number;
  refundedSales: number;
  qrUrl?: string | null;
}

interface Sale {
  orderId: string;
  bookingId: string | null;
  email: string | null;
  code: string | null;
  linkId: string | null;
  createdAt: string | null;
  state: string;
  tickets: number;
  base: number;
  percent: number;
  commission: number;
  settled: boolean;
}

interface EventOption { _id: string; title: string; date?: string }

const CARD = 'bg-zinc-950 border border-white/10 rounded-3xl p-6 sm:p-8';
const FIELD = 'w-full bg-black/40 border border-white/10 p-4 rounded-2xl outline-none focus:border-brandRed transition-colors font-medium text-[15px] placeholder:text-zinc-600';
const LABEL = 'block text-[11px] font-bold uppercase tracking-widest text-zinc-500 ml-3 mb-2';
const BTN = 'inline-flex items-center justify-center gap-2 font-black uppercase tracking-widest rounded-2xl transition-all active:scale-95 disabled:opacity-50';

const rupees = (n: number) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function ReferralsAdminPage() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [partners, setPartners] = useState<Partner[]>([]);
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [report, setReport] = useState<ReportRow[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [events, setEvents] = useState<EventOption[]>([]);
  const [qrImages, setQrImages] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [refRes, evRes] = await Promise.all([
        fetch('/api/admin/referrals').then((r) => r.json()),
        fetch('/api/events?scope=admin').then((r) => r.json()).catch(() => []),
      ]);
      if (refRes?.error) {
        setError(refRes.error);
      } else {
        setPartners(refRes.partners || []);
        setLinks(refRes.links || []);
        setReport(refRes.report || []);
        setSales(refRes.sales || []);
        setTruncated(refRes.truncated === true);
      }
      const list = Array.isArray(evRes) ? evRes : (evRes?.events || []);
      setEvents(list.map((e: Record<string, unknown>) => ({
        _id: String(e._id), title: String(e.title ?? 'Untitled'), date: e.date ? String(e.date) : undefined,
      })));
    } catch {
      setError('Could not load the referrals screen.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // QR images are drawn in the browser from the short /r/<code> URL, so nothing has to be
  // stored or served: the code IS the data.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const next: Record<string, string> = {};
      for (const l of links) {
        try {
          next[l.id] = await QRCode.toDataURL(l.qrUrl, { margin: 2, width: 480, errorCorrectionLevel: 'M' });
        } catch { /* a QR that will not draw is not worth failing the page over */ }
      }
      if (!cancelled) setQrImages(next);
    })();
    return () => { cancelled = true; };
  }, [links]);

  const send = async (method: 'POST' | 'PATCH' | 'DELETE', body: Record<string, unknown>) => {
    setBusy(true);
    try {
      const res = await fetch('/api/admin/referrals', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'That did not work.');
      await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not work.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const copy = (url: string, id: string) => {
    navigator.clipboard?.writeText(url).then(() => {
      setCopied(id);
      setTimeout(() => setCopied(null), 1500);
    }).catch(() => undefined);
  };

  const download = (link: LinkRow) => {
    const data = qrImages[link.id];
    if (!data) return;
    const a = document.createElement('a');
    a.href = data;
    // Named after the business and event, because these get emailed to a shop owner who should
    // not have to work out which of four attachments is theirs.
    a.download = `QR-${link.code}.png`;
    a.click();
  };

  const totals = useMemo(() => ({
    outstanding: report.reduce((n, r) => n + r.outstanding, 0),
    earned: report.reduce((n, r) => n + r.earned, 0),
    pending: report.reduce((n, r) => n + r.pending, 0),
    scans: report.reduce((n, r) => n + r.scans, 0),
    signups: report.reduce((n, r) => n + r.signups, 0),
    sales: report.reduce((n, r) => n + r.sales, 0),
    tickets: report.reduce((n, r) => n + r.tickets, 0),
  }), [report]);

  if (loading) {
    return (
      <div className="min-h-screen bg-black text-white flex items-center justify-center">
        <Loader2 className="animate-spin text-brandRed" size={32} />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-black text-white pb-32">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 pt-10">

        <Link href="/admin" className="inline-flex items-center gap-2 text-[11px] font-bold uppercase tracking-widest text-zinc-500 hover:text-white transition-colors mb-6">
          <ChevronLeft size={14} /> Admin
        </Link>

        <header className="mb-10">
          <div className="flex items-center gap-3 mb-3">
            <QrCode className="text-brandRed" size={28} />
            <h1 className="text-3xl sm:text-4xl font-black uppercase italic tracking-tighter">Referral QR Codes</h1>
          </div>
          <p className="text-sm font-medium text-zinc-400 max-w-2xl leading-relaxed">
            Give a business a QR code for an event. Anyone who scans it and buys within 30 days
            is credited to them, and their cut is worked out from the ticket price after
            discounts, before loyalty points.
          </p>
        </header>

        {error && (
          <div className="mb-8 flex items-start gap-3 bg-brandRed/10 border border-brandRed/30 rounded-2xl p-5">
            <AlertTriangle className="text-brandRed shrink-0 mt-0.5" size={18} />
            <p className="text-sm font-bold text-brandRed leading-relaxed">{error}</p>
          </div>
        )}

        {/* ---- the money, first ------------------------------------------------------ */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4 mb-10">
          <Stat icon={<IndianRupee size={16} />} label="Owed now" value={rupees(totals.outstanding)} accent="text-brandRed" />
          <Stat icon={<TrendingUp size={16} />} label="Earned all time" value={rupees(totals.earned)} />
          <Stat icon={<ScanLine size={16} />} label="Scans" value={totals.scans.toLocaleString('en-IN')} />
          {/* The middle of the funnel. Sits between scans and tickets because that is where it
              belongs in the story a shop owner is told. */}
          <Stat icon={<Users size={16} />} label="Signed in after" value={totals.signups.toLocaleString('en-IN')} />
          <Stat icon={<Ticket size={16} />} label="Tickets sold" value={totals.tickets.toLocaleString('en-IN')} />
        </div>

        {truncated && (
          <div className="mb-8 flex items-start gap-3 bg-amber-500/10 border border-amber-500/30 rounded-2xl p-5">
            <AlertTriangle className="text-amber-400 shrink-0 mt-0.5" size={18} />
            <p className="text-sm font-bold text-amber-400 leading-relaxed">
              There are more referred sales than this screen reads in one go, so the totals below
              are incomplete and understate what is owed. Do not pay from these figures.
            </p>
          </div>
        )}

        {totals.pending > 0 && (
          <p className="text-[11px] font-bold uppercase tracking-widest text-amber-400 mb-10 ml-1">
            {rupees(totals.pending)} on sales that are paid but not yet issued — not owed until the passes go out.
          </p>
        )}

        <PayoutReport
          report={report}
          sales={sales}
          busy={busy}
          onPay={(partnerId, amount, orderIds, method, reference) =>
            send('POST', { kind: 'payout', partnerId, amount, orderIds, method, reference })}
        />

        <SalesLedger sales={sales} report={report} />

        <QrSection
          links={links}
          partners={partners}
          events={events}
          qrImages={qrImages}
          copied={copied}
          busy={busy}
          onCopy={copy}
          onDownload={download}
          onCreate={(body) => send('POST', { kind: 'link', ...body })}
          onToggle={(id, active) => send('PATCH', { kind: 'link', id, active })}
          onRate={(id, commissionPercent) => send('PATCH', { kind: 'link', id, commissionPercent })}
          onDelete={(id) => send('DELETE', { kind: 'link', id })}
        />

        <PartnerSection
          partners={partners}
          busy={busy}
          onCreate={(body) => send('POST', { kind: 'partner', ...body })}
          onToggle={(id, active) => send('PATCH', { kind: 'partner', id, active })}
          onDelete={(id) => send('DELETE', { kind: 'partner', id })}
        />
      </div>
    </div>
  );
}

function Stat({ icon, label, value, accent = 'text-white' }: { icon: React.ReactNode; label: string; value: string; accent?: string }) {
  return (
    <div className="bg-zinc-950 border border-white/10 rounded-2xl p-5">
      <div className="flex items-center gap-2 text-zinc-500 mb-2">
        {icon}
        <span className="text-[10px] font-bold uppercase tracking-widest">{label}</span>
      </div>
      <p className={`text-xl sm:text-2xl font-black tracking-tight ${accent}`}>{value}</p>
    </div>
  );
}

/* ---------------------------------------------------------------- the report ---------------- */

/** How many rows to draw. The report above is the total; this is for looking things up. */
const LEDGER_ROWS = 200;

const STATE_STYLE: Record<string, { label: string; className: string }> = {
  EARNED: { label: 'Earned', className: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30' },
  PARTIAL: { label: 'Part refunded', className: 'bg-amber-500/10 text-amber-400 border-amber-500/30' },
  PENDING: { label: 'Not issued yet', className: 'bg-sky-500/10 text-sky-400 border-sky-500/30' },
  REVERSED: { label: 'Refunded', className: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30' },
  VOID: { label: 'Nothing owed', className: 'bg-zinc-500/10 text-zinc-500 border-zinc-500/20' },
};

/**
 * Every referred sale, one row each: who bought, which pass, and which business gets the cut.
 *
 * The report above answers "what do we owe"; this answers "which sale was that", which is the
 * question that actually comes up — a shop disputes a number, or somebody wants to check a
 * particular booking really did come through a QR. Without it the totals have to be taken on
 * trust, and a business asking about one ticket cannot be answered at all.
 *
 * ADMIN ONLY, and it must stay that way. These rows carry buyer email addresses. An admin
 * already sees every booking on this site, so nothing is revealed here that was not already
 * theirs to see — but handing this view, or an export of it, to a referring business would be
 * passing our customers’ personal data to a third party they never agreed to. If a business
 * ever gets its own view, it gets counts and amounts, never names.
 *
 * Collapsed by default: it is a lookup tool, not the headline.
 */
function SalesLedger({ sales, report }: { sales: Sale[]; report: ReportRow[] }) {
  const [open, setOpen] = useState(false);

  // linkId -> the report line, for the business and event names. Matched on the link id, never
  // the printed code, for the same reason the payout matching is: the id is what the sale points
  // at, and the code is only a label on a sticker.
  const byLink = useMemo(() => {
    const m = new Map<string, ReportRow>();
    for (const r of report) m.set(r.linkId, r);
    return m;
  }, [report]);

  const shown = sales.slice(0, LEDGER_ROWS);

  return (
    <section className="mb-12">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-3 mb-4 group"
      >
        <h2 className="text-lg font-black uppercase italic tracking-tight flex items-center gap-2">
          <Receipt size={16} className="text-brandRed" /> Referred sales
          <span className="text-[11px] font-bold uppercase tracking-widest text-zinc-600 not-italic">
            {sales.length}
          </span>
        </h2>
        <span className="text-zinc-500 group-hover:text-white transition-colors">
          {open ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
        </span>
      </button>

      {open && (
        sales.length === 0 ? (
          <div className={`${CARD} text-center`}>
            <p className="text-sm font-bold uppercase tracking-widest text-zinc-600">
              Nothing has sold through a QR yet.
            </p>
          </div>
        ) : (
          <>
            <div className={`${CARD} overflow-x-auto p-0 sm:p-0`}>
              <table className="w-full text-left min-w-[900px]">
                <thead>
                  <tr className="border-b border-white/10">
                    {['When', 'Buyer', 'Booking', 'Business', 'Event', 'Passes', 'Ticket value', 'Rate', 'Commission', 'Status'].map((h) => (
                      <th key={h} className="px-4 py-4 text-[10px] font-bold uppercase tracking-widest text-zinc-500 whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((s) => {
                    const row = s.linkId ? byLink.get(s.linkId) : undefined;
                    const badge = STATE_STYLE[s.state] ?? { label: s.state, className: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/20' };
                    return (
                      <tr key={s.orderId} className="border-b border-white/5 last:border-0 hover:bg-white/[0.02] transition-colors">
                        <td className="px-4 py-4 text-xs font-medium text-zinc-400 whitespace-nowrap">
                          {s.createdAt
                            ? new Date(s.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: '2-digit' })
                            : '—'}
                        </td>
                        <td className="px-4 py-4 text-xs font-medium text-zinc-300 max-w-[200px] truncate">{s.email || '—'}</td>
                        <td className="px-4 py-4 text-[10px] font-mono text-zinc-500 whitespace-nowrap">{s.bookingId || '—'}</td>
                        <td className="px-4 py-4 text-sm font-bold text-white max-w-[160px] truncate">
                          {/* A sale whose QR was deleted keeps its code but loses the link row. */}
                          {row?.businessName || s.code || '—'}
                        </td>
                        <td className="px-4 py-4 text-xs font-medium text-zinc-400 max-w-[160px] truncate">{row?.eventTitle || '—'}</td>
                        <td className="px-4 py-4 text-sm font-bold text-zinc-300">{s.tickets}</td>
                        <td className="px-4 py-4 text-sm font-medium text-zinc-400 whitespace-nowrap">{rupees(s.base)}</td>
                        <td className="px-4 py-4 text-sm font-bold text-sky-400 whitespace-nowrap">{s.percent}%</td>
                        <td className="px-4 py-4 text-sm font-black text-white whitespace-nowrap">
                          {rupees(s.commission)}
                          {s.settled && (
                            <span className="block text-[9px] font-black uppercase tracking-widest text-emerald-500 mt-1">Paid</span>
                          )}
                        </td>
                        <td className="px-4 py-4">
                          <span className={`inline-block text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded-lg border whitespace-nowrap ${badge.className}`}>
                            {badge.label}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {sales.length > shown.length && (
              <p className="text-[11px] font-bold uppercase tracking-widest text-zinc-600 mt-3 ml-1">
                Showing the {LEDGER_ROWS} most recent of {sales.length}. The totals above count them all.
              </p>
            )}
          </>
        )
      )}
    </section>
  );
}

function PayoutReport({ report, sales, busy, onPay }: {
  report: ReportRow[];
  sales: Sale[];
  busy: boolean;
  onPay: (partnerId: string, amount: number, orderIds: string[], method: string, reference: string) => Promise<boolean>;
}) {
  const [paying, setPaying] = useState<ReportRow | null>(null);
  const [method, setMethod] = useState('UPI');
  const [reference, setReference] = useState('');

  // Which sales a payout would settle: this QR's, earning, not already settled.
  //
  // Matched on linkId rather than the code. Codes are unique today, but a code is a label on a
  // printed sticker and a link id is the thing the sale actually points at — matching money on
  // the label is the kind of shortcut that settles the wrong business the day one gets reused.
  const unsettled = (row: ReportRow) =>
    sales.filter((s) => s.linkId === row.linkId && !s.settled && (s.state === 'EARNED' || s.state === 'PARTIAL'));

  return (
    <section className="mb-12">
      <h2 className="text-lg font-black uppercase italic tracking-tight mb-4 flex items-center gap-2">
        <Percent size={16} className="text-brandRed" /> What each business has earned
      </h2>

      {report.length === 0 ? (
        <div className={`${CARD} text-center`}>
          <p className="text-sm font-bold uppercase tracking-widest text-zinc-600">
            No QR codes yet. Add a business below, then mint its QR.
          </p>
        </div>
      ) : (
        <div className={`${CARD} overflow-x-auto p-0 sm:p-0`}>
          <table className="w-full text-left min-w-[900px]">
            <thead>
              <tr className="border-b border-white/10">
                {/* Scans / Signed in / Sales sit next to each other on purpose: read left to
                    right they are the funnel, and the step where a QR loses people is the thing
                    a shop owner actually asks about. */}
                {['Business', 'Event', 'Scans', 'Signed in', 'Sales', 'Passes', 'Ticket value', 'Rate', 'Earned', 'Paid', 'Owed', ''].map((h) => (
                  <th key={h} className="px-4 py-4 text-[10px] font-bold uppercase tracking-widest text-zinc-500 whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {report.map((r) => (
                <tr key={r.linkId} className="border-b border-white/5 last:border-0 hover:bg-white/[0.02] transition-colors">
                  <td className="px-4 py-4">
                    <p className="text-sm font-bold text-white">{r.businessName}</p>
                    {r.code && <p className="text-[10px] font-mono text-zinc-600 mt-0.5">{r.code}</p>}
                  </td>
                  <td className="px-4 py-4 text-xs font-medium text-zinc-400 max-w-[180px] truncate">{r.eventTitle || '—'}</td>
                  <td className="px-4 py-4 text-sm font-bold text-zinc-300">{r.scans}</td>
                  {/* Scanned, then signed in — so the credit no longer depends on that one
                      browser. The gap between this and Scans is passers-by; the gap between
                      this and Sales is the price or the show, not the shop. */}
                  <td className="px-4 py-4 text-sm font-bold text-zinc-300">{r.signups}</td>
                  <td className="px-4 py-4 text-sm font-bold text-zinc-300">
                    {r.sales}
                    {r.refundedSales > 0 && (
                      <span className="text-[10px] font-bold text-zinc-600 ml-1">(+{r.refundedSales} refunded)</span>
                    )}
                  </td>
                  <td className="px-4 py-4 text-sm font-bold text-zinc-300">{r.tickets}</td>
                  <td className="px-4 py-4 text-sm font-medium text-zinc-400 whitespace-nowrap">{rupees(r.grossBase)}</td>
                  <td className="px-4 py-4 text-sm font-bold text-sky-400 whitespace-nowrap">{r.percent}%</td>
                  <td className="px-4 py-4 text-sm font-bold text-white whitespace-nowrap">{rupees(r.earned)}</td>
                  <td className="px-4 py-4 text-sm font-medium text-zinc-500 whitespace-nowrap">
                    {rupees(r.settled)}
                    {/* Paid more than was ever earned — almost always a ticket refunded after
                        payout. Flagged rather than floored away, so it can be clawed back or
                        netted off the next payment instead of quietly disappearing. */}
                    {r.overpaid > 0 && (
                      <span className="block text-[9px] font-black uppercase tracking-widest text-amber-400 mt-1">
                        Overpaid {rupees(r.overpaid)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-4 text-sm font-black text-brandRed whitespace-nowrap">{rupees(r.outstanding)}</td>
                  <td className="px-4 py-4">
                    {r.outstanding > 0 && (
                      <button
                        onClick={() => { setPaying(r); setReference(''); }}
                        className={`${BTN} text-[9px] px-3 py-2 bg-white/5 border border-white/10 text-white hover:bg-white hover:text-black`}
                      >
                        Mark paid
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <TribeConfirm
        isOpen={!!paying}
        tone="action"
        icon={<IndianRupee size={22} />}
        title="Record a payment"
        confirmLabel="Record it"
        loadingLabel="Recording"
        loading={busy}
        onCancel={() => setPaying(null)}
        onConfirm={async () => {
          if (!paying) return;
          const ids = unsettled(paying).map((s) => s.orderId);
          const ok = await onPay(paying.partnerId, paying.outstanding, ids, method, reference);
          if (ok) setPaying(null);
        }}
      >
        {paying && (
          <div className="space-y-4 text-left">
            <div className="bg-black/40 border border-white/10 rounded-2xl p-4 space-y-2">
              <Row label="Business" value={paying.businessName} />
              <Row label="Event" value={paying.eventTitle || '—'} />
              <Row label="Sales settled" value={String(unsettled(paying).length)} />
              <div className="pt-2 border-t border-white/10">
                <Row label="Amount" value={rupees(paying.outstanding)} strong />
              </div>
            </div>
            <div>
              <label className={LABEL}>How it was paid</label>
              <input value={method} onChange={(e) => setMethod(e.target.value)} className={FIELD} placeholder="UPI / bank transfer / cash" />
            </div>
            <div>
              <label className={LABEL}>Reference (optional)</label>
              <input value={reference} onChange={(e) => setReference(e.target.value)} className={FIELD} placeholder="UTR or transaction id" />
            </div>
            <p className="text-[11px] font-bold text-zinc-500 leading-relaxed">
              This records that the money went out. It does not send anything — pay them in your
              banking app, then log it here so the sales stop showing as owed.
            </p>
          </div>
        )}
      </TribeConfirm>
    </section>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-[10px] font-bold uppercase tracking-widest text-zinc-500">{label}</span>
      <span className={strong ? 'text-base font-black text-white' : 'text-sm font-bold text-zinc-200'}>{value}</span>
    </div>
  );
}

/* ---------------------------------------------------------------- the QRs ------------------- */

function QrSection({ links, partners, events, qrImages, copied, busy, onCopy, onDownload, onCreate, onToggle, onRate, onDelete }: {
  links: LinkRow[];
  partners: Partner[];
  events: EventOption[];
  qrImages: Record<string, string>;
  copied: string | null;
  busy: boolean;
  onCopy: (url: string, id: string) => void;
  onDownload: (link: LinkRow) => void;
  onCreate: (body: Record<string, unknown>) => Promise<boolean>;
  onToggle: (id: string, active: boolean) => Promise<boolean>;
  onRate: (id: string, percent: number) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [partnerId, setPartnerId] = useState('');
  const [eventId, setEventId] = useState('');
  const [percent, setPercent] = useState('10');
  const [confirmDelete, setConfirmDelete] = useState<LinkRow | null>(null);

  // The code follows whatever business and event are picked, until a human types over it.
  //
  // Derived during render rather than synced in an effect: an effect here would set state on
  // every change to the dropdowns and render twice for each one. `null` means "nobody has
  // typed", which is a different thing from an empty box somebody cleared on purpose.
  const [typedCode, setTypedCode] = useState<string | null>(null);
  const suggested = useMemo(() => {
    const business = partners.find((p) => p.id === partnerId)?.business_name;
    const event = events.find((e) => e._id === eventId)?.title;
    return business ? suggestCode(business, event) : '';
  }, [partnerId, eventId, partners, events]);
  const code = typedCode ?? suggested;

  const reset = () => {
    setOpen(false); setPartnerId(''); setEventId(''); setPercent('10'); setTypedCode(null);
  };

  const activePartners = partners.filter((p) => p.active);

  return (
    <section className="mb-12">
      <div className="flex items-center justify-between gap-4 mb-4">
        <h2 className="text-lg font-black uppercase italic tracking-tight flex items-center gap-2">
          <QrCode size={16} className="text-brandRed" /> The QR codes
        </h2>
        <button
          onClick={() => setOpen((v) => !v)}
          disabled={activePartners.length === 0}
          className={`${BTN} text-[10px] px-4 py-2.5 bg-brandRed text-white hover:bg-white hover:text-black`}
        >
          <Plus size={14} /> New QR
        </button>
      </div>

      {activePartners.length === 0 && (
        <p className="text-[11px] font-bold uppercase tracking-widest text-zinc-600 mb-4 ml-1">
          Add a business first.
        </p>
      )}

      {open && (
        <div className={`${CARD} mb-6`}>
          <div className="grid sm:grid-cols-2 gap-5">
            <div>
              <label className={LABEL}>Business</label>
              <select value={partnerId} onChange={(e) => setPartnerId(e.target.value)} className={FIELD}>
                <option value="">Choose…</option>
                {activePartners.map((p) => <option key={p.id} value={p.id}>{p.business_name}</option>)}
              </select>
            </div>
            <div>
              <label className={LABEL}>Event</label>
              <select value={eventId} onChange={(e) => setEventId(e.target.value)} className={FIELD}>
                <option value="">Choose…</option>
                {events.map((e) => <option key={e._id} value={e._id}>{e.title}{e.date ? ` — ${e.date}` : ''}</option>)}
              </select>
            </div>
            <div>
              <label className={LABEL}>Their cut (%)</label>
              <input
                type="number" min="0.01" max={MAX_COMMISSION_PERCENT} step="0.5"
                value={percent} onChange={(e) => setPercent(e.target.value)} className={FIELD}
              />
            </div>
            <div>
              <label className={LABEL}>Code (goes in the QR link)</label>
              <input
                value={code}
                onChange={(e) => setTypedCode(e.target.value.toUpperCase())}
                className={`${FIELD} font-mono`}
                placeholder="JOBKUR-MOCHA"
              />
            </div>
          </div>
          <div className="flex items-center gap-3 mt-6">
            <button
              disabled={busy || !partnerId || !eventId}
              onClick={async () => {
                const ok = await onCreate({ partnerId, eventId, commissionPercent: percent, code });
                if (ok) reset();
              }}
              className={`${BTN} text-[11px] px-6 py-3.5 bg-brandRed text-white hover:bg-white hover:text-black`}
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />} Create QR
            </button>
            <button onClick={reset} className="text-[11px] font-bold uppercase tracking-widest text-zinc-500 hover:text-white transition-colors">
              Cancel
            </button>
          </div>
          <p className="text-[11px] font-bold text-zinc-600 leading-relaxed mt-5">
            The code and the event cannot be changed later — the QR ends up printed on somebody&apos;s
            counter. The rate can.
          </p>
        </div>
      )}

      {links.length === 0 ? (
        <div className={`${CARD} text-center`}>
          <p className="text-sm font-bold uppercase tracking-widest text-zinc-600">No QR codes yet.</p>
        </div>
      ) : (
        <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {links.map((l) => {
            const partner = partners.find((p) => p.id === l.partner_id);
            const live = l.active && partner?.active !== false;
            return (
              <div key={l.id} className={`${CARD} ${live ? '' : 'opacity-60'}`}>
                <div className="flex items-start justify-between gap-3 mb-4">
                  <div className="min-w-0">
                    <p className="text-sm font-black text-white truncate">{partner?.business_name ?? 'Unknown'}</p>
                    <p className="text-[11px] font-medium text-zinc-500 truncate mt-0.5">{l.eventTitle}</p>
                  </div>
                  <span className={`shrink-0 text-[9px] font-black uppercase tracking-widest px-2 py-1 rounded-full border ${
                    live ? 'text-green-400 border-green-500/30 bg-green-500/10' : 'text-zinc-500 border-white/10 bg-white/5'
                  }`}>
                    {l.active ? (partner?.active === false ? 'Business off' : 'Live') : 'Off'}
                  </span>
                </div>

                {qrImages[l.id] && (
                  // White padding is not decoration: a dark-on-dark QR will not scan.
                  <div className="bg-white rounded-2xl p-3 mb-4">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={qrImages[l.id]} alt={`QR for ${partner?.business_name}`} className="w-full h-auto block" />
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 mb-4">
                  <code className="text-[11px] font-mono text-zinc-400 truncate">{l.qrUrl.replace(/^https?:\/\//, '')}</code>
                  <button onClick={() => onCopy(l.qrUrl, l.id)} className="shrink-0 text-zinc-500 hover:text-white transition-colors" title="Copy link">
                    {copied === l.id ? <Check size={14} className="text-green-400" /> : <Copy size={14} />}
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-3 mb-4">
                  <div className="bg-black/40 border border-white/10 rounded-xl p-3">
                    <p className="text-[9px] font-bold uppercase tracking-widest text-zinc-500 mb-1">Scans</p>
                    <p className="text-lg font-black text-white">{l.scans}</p>
                  </div>
                  <div className="bg-black/40 border border-white/10 rounded-xl p-3">
                    <p className="text-[9px] font-bold uppercase tracking-widest text-zinc-500 mb-1">Their cut</p>
                    <div className="flex items-baseline gap-1">
                      <input
                        type="number" min="0.01" max={MAX_COMMISSION_PERCENT} step="0.5"
                        defaultValue={l.commission_percent}
                        onBlur={(e) => {
                          const v = Number(e.target.value);
                          if (v !== Number(l.commission_percent)) onRate(l.id, v);
                        }}
                        className="w-12 bg-transparent text-lg font-black text-sky-400 outline-none border-b border-transparent focus:border-sky-400"
                      />
                      <span className="text-sm font-black text-sky-400">%</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={() => onDownload(l)}
                    disabled={!qrImages[l.id]}
                    className={`${BTN} flex-1 text-[9px] px-3 py-2.5 bg-white/5 border border-white/10 text-white hover:bg-white hover:text-black`}
                  >
                    <Download size={12} /> PNG
                  </button>
                  <button
                    onClick={() => onToggle(l.id, !l.active)}
                    disabled={busy}
                    className={`${BTN} text-[9px] px-3 py-2.5 bg-white/5 border border-white/10 text-zinc-400 hover:text-white`}
                    title={l.active ? 'Switch off' : 'Switch on'}
                  >
                    <Power size={12} />
                  </button>
                  <button
                    onClick={() => setConfirmDelete(l)}
                    disabled={busy}
                    className={`${BTN} text-[9px] px-3 py-2.5 bg-white/5 border border-white/10 text-zinc-500 hover:text-brandRed`}
                    title="Delete"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <TribeConfirm
        isOpen={!!confirmDelete}
        title="Delete this QR?"
        message={confirmDelete ? `${confirmDelete.code} will stop working. Anyone who scans the printed code will land on the events page instead.` : ''}
        loading={busy}
        onCancel={() => setConfirmDelete(null)}
        onConfirm={async () => {
          if (!confirmDelete) return;
          const ok = await onDelete(confirmDelete.id);
          if (ok) setConfirmDelete(null);
        }}
      />
    </section>
  );
}

/* ---------------------------------------------------------------- businesses ---------------- */

function PartnerSection({ partners, busy, onCreate, onToggle, onDelete }: {
  partners: Partner[];
  busy: boolean;
  onCreate: (body: Record<string, unknown>) => Promise<boolean>;
  onToggle: (id: string, active: boolean) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ businessName: '', contactName: '', contactPhone: '', contactEmail: '', payoutDetails: '', note: '' });
  const [confirmDelete, setConfirmDelete] = useState<Partner | null>(null);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <section>
      <div className="flex items-center justify-between gap-4 mb-4">
        <h2 className="text-lg font-black uppercase italic tracking-tight flex items-center gap-2">
          <Store size={16} className="text-brandRed" /> The businesses
        </h2>
        <button onClick={() => setOpen((v) => !v)} className={`${BTN} text-[10px] px-4 py-2.5 bg-white/5 border border-white/10 text-white hover:bg-white hover:text-black`}>
          <Plus size={14} /> Add business
        </button>
      </div>

      {open && (
        <div className={`${CARD} mb-6`}>
          <div className="grid sm:grid-cols-2 gap-5">
            <div className="sm:col-span-2">
              <label className={LABEL}>Business name</label>
              <input value={form.businessName} onChange={set('businessName')} className={FIELD} placeholder="Cafe Mocha, Baner" />
            </div>
            <div>
              <label className={LABEL}>Contact person</label>
              <input value={form.contactName} onChange={set('contactName')} className={FIELD} placeholder="Optional" />
            </div>
            <div>
              <label className={LABEL}>Phone</label>
              <input value={form.contactPhone} onChange={set('contactPhone')} className={FIELD} placeholder="Optional" />
            </div>
            <div>
              <label className={LABEL}>Email</label>
              <input value={form.contactEmail} onChange={set('contactEmail')} className={FIELD} placeholder="Optional" />
            </div>
            <div>
              <label className={LABEL}>How to pay them</label>
              <input value={form.payoutDetails} onChange={set('payoutDetails')} className={FIELD} placeholder="UPI id or bank details" />
            </div>
          </div>
          <div className="flex items-center gap-3 mt-6">
            <button
              disabled={busy || form.businessName.trim().length < 2}
              onClick={async () => {
                const ok = await onCreate(form);
                if (ok) { setForm({ businessName: '', contactName: '', contactPhone: '', contactEmail: '', payoutDetails: '', note: '' }); setOpen(false); }
              }}
              className={`${BTN} text-[11px] px-6 py-3.5 bg-brandRed text-white hover:bg-white hover:text-black`}
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />} Add
            </button>
            <button onClick={() => setOpen(false)} className="text-[11px] font-bold uppercase tracking-widest text-zinc-500 hover:text-white transition-colors">
              Cancel
            </button>
          </div>
        </div>
      )}

      {partners.length === 0 ? (
        <div className={`${CARD} text-center`}>
          <p className="text-sm font-bold uppercase tracking-widest text-zinc-600">No businesses yet.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {partners.map((p) => (
            <div key={p.id} className={`bg-zinc-950 border border-white/10 rounded-2xl p-5 flex items-center justify-between gap-4 ${p.active ? '' : 'opacity-60'}`}>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="text-sm font-black text-white">{p.business_name}</p>
                  {!p.active && <span className="text-[9px] font-black uppercase tracking-widest text-zinc-500 border border-white/10 bg-white/5 px-2 py-0.5 rounded-full">Off</span>}
                </div>
                <p className="text-[11px] font-medium text-zinc-500 mt-1 truncate">
                  {[p.contact_name, p.contact_phone, p.contact_email].filter(Boolean).join(' · ') || 'No contact details'}
                </p>
                {p.payout_details && <p className="text-[11px] font-mono text-zinc-600 mt-1 truncate">{p.payout_details}</p>}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button onClick={() => onToggle(p.id, !p.active)} disabled={busy} className={`${BTN} text-[9px] px-3 py-2 bg-white/5 border border-white/10 text-zinc-400 hover:text-white`} title={p.active ? 'Switch off' : 'Switch on'}>
                  <Power size={12} />
                </button>
                <button onClick={() => setConfirmDelete(p)} disabled={busy} className={`${BTN} text-[9px] px-3 py-2 bg-white/5 border border-white/10 text-zinc-500 hover:text-brandRed`} title="Delete">
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <TribeConfirm
        isOpen={!!confirmDelete}
        title="Delete this business?"
        message={confirmDelete ? `${confirmDelete.business_name} and all of their QR codes will be removed. This is refused if they have any sales.` : ''}
        loading={busy}
        onCancel={() => setConfirmDelete(null)}
        onConfirm={async () => {
          if (!confirmDelete) return;
          const ok = await onDelete(confirmDelete.id);
          if (ok) setConfirmDelete(null);
        }}
      />
    </section>
  );
}
