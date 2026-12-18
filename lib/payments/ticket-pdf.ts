import jsPDF from 'jspdf';
import { LOGO_DATA_URI } from './logo-data';
import QRCode from 'qrcode';
import { buildReceipt, buildScanUrl, formatEventDate, formatEventTime, formatIst, formatRupees, pdfSafe } from './format';
import { admitsLabel, groupSizeOf, isGroup, seatRangeLabel } from './scan';
import { TERMS, termsNumber } from '../events/terms';
import { PDF_SUPPORT_LINE, SUPPORT_EMAIL, SUPPORT_PHONE } from '../events/support';
import { ticketNotes } from '../events/description';

export interface TicketPdfInput {
  bookingId: string;
  purchaserEmail: string;
  event: { title?: string; date?: string; time?: string; location?: string; description?: string } | null;
  tickets: { categoryName: string; ticketNumber: string; unitPrice: number; status?: 'ISSUED' | 'CHECKED_IN' | 'REFUNDED'; groupSize?: number; groupSeats?: string[]; admitted?: number; free?: boolean; couponCode?: string }[];
  pointsApplied: number;
  logoBase64: string | null;
  baseUrl: string;
  /** Known payment details make the receipt exact. Optional: without them the receipt is derived from the passes. */
  payment?: { orderId?: string | null; paymentId?: string | null; totalPaidPaise?: number | null; extraCharge?: number | null; paidAt?: Date | string | null };
  /**
   * A pass that was given, not sold: it prints no receipt page.
   *
   * Nothing was charged, so that page came out as a column of zeroes under the heading RECEIPT,
   * with a convenience-fee line, a TOTAL PAID of 0 and a note explaining gateway charges - a
   * bill for nothing, handed to a guest. The passes and the terms are the whole document here.
   *
   * Keyed on the booking's `source` and not on the prices, because a pass can cost nothing and
   * still belong to a real sale: a hundred-percent coupon is a purchase, with an order id and a
   * gateway record, and that receipt is worth printing.
   */
  complimentary?: boolean;
  /**
   * Signs each pass QR so a hand-made one is refused at the gate. Injected rather than imported
   * so this module stays free of secrets and testable on its own; the server passes
   * `signTicket` from ticket-signature.ts. Without it the QR is unsigned, which is what
   * already-printed passes look like.
   */
  signTicket?: (bookingId: string, ticketNumber: string) => string;
}

export async function fetchLogoBase64(baseUrl: string): Promise<string | null> {
  try {
    const logoRes = await fetch(`${baseUrl}/logo_main.png`);
    if (!logoRes.ok) return LOGO_DATA_URI;
    const logoBuffer = await logoRes.arrayBuffer();
    return `data:image/png;base64,${Buffer.from(logoBuffer).toString('base64')}`;
  } catch {
    console.error('Failed to fetch Puneri Mallus logo, using the embedded copy');
    return LOGO_DATA_URI;
  }
}

// ---- layout (millimetres, A4 portrait) ------------------------------------------------------------
const W = 210;
const H = 297;
const M = 16; // page margin
const CW = W - M * 2; // content width

const RED: [number, number, number] = [220, 38, 38];
const INK: [number, number, number] = [17, 24, 39];
const MUTED: [number, number, number] = [107, 114, 128];
const LINE: [number, number, number] = [209, 213, 219];
const PANEL: [number, number, number] = [249, 250, 251];
const GREEN: [number, number, number] = [22, 163, 74];
const AMBER: [number, number, number] = [217, 119, 6];

const RULES = [
  'Please present this e-ticket along with a valid Government ID at the entry gate.',
  'This ticket is non-refundable, non-transferable, and valid for one person only.',
  "Entry gates close 30 minutes prior to the show's commencement.",
  'Any form of outside food, beverages, or hazardous items are strictly prohibited.',
  'Management reserves the right of admission and may conduct security checks.',
];

type Doc = jsPDF;

/** Width of text that is drawn with letter spacing (getTextWidth alone ignores the spacing). */
const spacedWidth = (doc: Doc, text: string, spacing: number) => doc.getTextWidth(text) + text.length * spacing;

const label = (doc: Doc, text: string, x: number, y: number, align: 'left' | 'right' | 'center' = 'left') => {
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7);
  doc.setTextColor(...MUTED);
  doc.setCharSpace(0.5);
  doc.text(text, x, y, { align });
  doc.setCharSpace(0);
};

function header(doc: Doc, logo: string | null, title: string, subtitle: string) {
  if (logo) {
    // Logo is 552x472; keep its proportions.
    // The "puneri" half of the wordmark is white with a thin outline, so on a white page it all
    // but disappears — it only reads against something dark. A black panel behind it gives those
    // white letters something to sit on; the red "MALLUS" is legible either way.
    //
    // The panel starts at the page margin rather than the logo, so its left edge lines up with
    // the title on the right and with the footer, and the logo is inset within it.
    // Padding is chosen so the logo keeps the exact vertical position it had before the panel
    // existed (y = 6), leaving the breathing room above the red rule at y = 40 unchanged.
    const pad = 2.5;
    const logoW = 32;
    const logoH = 32 * (472 / 552);
    const boxX = M;
    const boxY = 6 - pad;

    doc.setFillColor(0, 0, 0);
    doc.roundedRect(boxX, boxY, logoW + pad * 2, logoH + pad * 2, 2.5, 2.5, 'F');
    doc.addImage(logo, 'PNG', boxX + pad, boxY + pad, logoW, logoH, 'pm-logo', 'FAST');
  } else {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(18);
    doc.setTextColor(...INK);
    doc.text('PUNERI', M, 20);
    doc.setTextColor(...RED);
    doc.text('MALLUS', M + doc.getTextWidth('PUNERI '), 20);
  }
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(20);
  doc.setTextColor(...INK);
  doc.setCharSpace(0.6);
  doc.text(title, W - M, 21, { align: 'right' });
  doc.setCharSpace(0);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(...MUTED);
  doc.text(subtitle, W - M, 28, { align: 'right' });
  doc.setFillColor(...RED);
  doc.rect(0, 40, W, 2.2, 'F');
}

function footer(doc: Doc, bookingRef: string, page: number, pages: number) {
  doc.setDrawColor(...LINE);
  doc.setLineWidth(0.3);
  doc.line(M, 281, W - M, 281);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(...MUTED);
  // The phone number belongs here, on every page: by the time someone needs it they are usually
  // at a gate with a problem, and the website is not what they have in their hand.
  doc.text(PDF_SUPPORT_LINE, M, 287);
  doc.text(`Booking ${bookingRef}   |   Page ${page} of ${pages}`, W - M, 287, { align: 'right' });
}

const wrap = (doc: Doc, text: string, width: number, maxLines: number): string[] => {
  const lines: string[] = doc.splitTextToSize(text, width);
  if (lines.length <= maxLines) return lines;
  const cut = lines.slice(0, maxLines);
  cut[maxLines - 1] = cut[maxLines - 1].replace(/\s*\S{0,3}$/, '') + '...';
  return cut;
};

/**
 * The green mark printed on a pass nobody paid for.
 *
 * Two different things reach it wearing the same `free` flag, and one word for both was wrong
 * in opposite directions:
 *
 *   an admin grant   the box office made this pass; nobody bought it and nobody typed a code.
 *                    "ADMIN GENERATED" is what the gate, the guest and anyone they forward it
 *                    to can all act on, and it is the wording the box office asked for.
 *   a coupon's gift  the buyer earned it inside a real purchase by typing a code. Calling that
 *                    admin generated would be untrue, so it keeps its own mark and names the
 *                    code, which is also the only way to tell later which offer gave it away.
 *
 * Keyed on the BOOKING, not the pass, because that is where the difference actually lives:
 * `ticket_bookings.source` says COMP or SALE, and a pass costing nothing says neither.
 */
export function freePassMark(adminGenerated: boolean | undefined, couponCode?: string | null): string {
  if (adminGenerated) return 'ADMIN GENERATED';
  return couponCode ? `COMPLIMENTARY - ${couponCode}` : 'COMPLIMENTARY';
}

/** Builds the e-ticket PDF: one page per pass, then a payment summary, then the terms. */
export async function buildTicketPdf(input: TicketPdfInput): Promise<jsPDF> {
  const { bookingId, purchaserEmail, event, tickets, pointsApplied, logoBase64, baseUrl, payment, signTicket, complimentary } = input;
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const ref = bookingId.split('-')[0].toUpperCase();
  const issued = payment?.paidAt ? formatIst(payment.paidAt) : formatIst(new Date());
  // One page per pass, then the receipt, then the terms everyone agreed to at checkout. A
  // complimentary booking has no receipt, so its terms page is the second-to-last number too -
  // the footer reads `totalPages` for both, which is why it needs saying only once.
  const totalPages = tickets.length + (complimentary ? 1 : 2);

  const title = pdfSafe(event?.title || 'Puneri Mallus Event').toUpperCase();
  const venue = pdfSafe(event?.location || 'Venue to be announced');
  const dateText = pdfSafe(formatEventDate(event?.date));
  const timeText = pdfSafe(formatEventTime(event?.time));

  for (let index = 0; index < tickets.length; index++) {
    const ticket = tickets[index];
    if (index > 0) doc.addPage();

    header(doc, logoBase64, 'E-TICKET', `Pass ${index + 1} of ${tickets.length}`);

    // Category chip + event title
    const category = pdfSafe(ticket.categoryName).toUpperCase() || 'GENERAL';
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setCharSpace(0.6);
    const chipW = spacedWidth(doc, category, 0.6) + 10;
    doc.setFillColor(...RED);
    doc.roundedRect(M, 51, chipW, 7.5, 3.75, 3.75, 'F');
    doc.setTextColor(255, 255, 255);
    doc.text(category, M + 4.5, 56.2); // left-aligned: centred text drifts with letter-spacing

    // A pass nobody paid for says so, in green, beside its category. It is an ordinary pass and
    // scans like one, but the gate, the buyer and anyone they hand it to should all be able to
    // see at a glance that nothing was paid for this seat — and where it came from.
    if (ticket.free) {
      const gift = pdfSafe(freePassMark(complimentary, ticket.couponCode)).toUpperCase();
      const giftW = spacedWidth(doc, gift, 0.6) + 10;
      doc.setFillColor(...GREEN);
      doc.roundedRect(M + chipW + 3, 51, giftW, 7.5, 3.75, 3.75, 'F');
      doc.setTextColor(255, 255, 255);
      doc.text(gift, M + chipW + 7.5, 56.2);
    }
    doc.setCharSpace(0);

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(21);
    doc.setTextColor(...INK);
    const titleLines = wrap(doc, title, CW, 3);
    doc.text(titleLines, M, 69, { lineHeightFactor: 1.2 });
    let y = 69 + titleLines.length * 8.9 + 5;

    // Date / time / admits
    const cols = [M, M + 64, M + 128];
    label(doc, 'DATE', cols[0], y);
    label(doc, 'TIME', cols[1], y);
    label(doc, 'ADMITS', cols[2], y);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.setTextColor(...INK);
    doc.text(dateText, cols[0], y + 6.5);
    doc.text(timeText, cols[1], y + 6.5);
    doc.text(admitsLabel(ticket.groupSize), cols[2], y + 6.5);
    y += 16;

    label(doc, 'VENUE', M, y);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(...INK);
    const venueLines = wrap(doc, venue, CW, 2);
    doc.text(venueLines, M, y + 6, { lineHeightFactor: 1.25 });
    y += 6 + venueLines.length * 5 + 9;

    // Ticket stub
    const cardH = 66;
    const perfX = M + 118;
    doc.setFillColor(...PANEL);
    doc.setDrawColor(...LINE);
    doc.setLineWidth(0.4);
    doc.roundedRect(M, y, CW, cardH, 3, 3, 'FD');
    doc.setLineDashPattern([1.6, 1.6], 0);
    doc.line(perfX, y + 4, perfX, y + cardH - 4);
    doc.setLineDashPattern([], 0);
    doc.setFillColor(255, 255, 255);
    doc.circle(perfX, y, 3.4, 'FD');
    doc.circle(perfX, y + cardH, 3.4, 'FD');
    // Hide the card edge inside the notches so they read as cut-outs.
    doc.setDrawColor(255, 255, 255);
    doc.setLineWidth(1);
    doc.line(perfX - 2.4, y + 0.5, perfX + 2.4, y + 0.5);
    doc.line(perfX - 2.4, y + cardH - 0.5, perfX + 2.4, y + cardH - 0.5);

    const lx = M + 8;
    label(doc, 'TICKET NUMBER', lx, y + 11);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(30);
    doc.setTextColor(...INK);
    doc.text(pdfSafe(ticket.ticketNumber), lx, y + 24);

    // The seats a group pass actually stands for.
    //
    // A group of five is ONE pass numbered after the first of its seats, so without this the
    // buyer reads a single number for five seats they paid for and reasonably concludes they
    // were sent one ticket. The big number stays the pass number — that is what the gate and
    // the box office key off — and the range sits under it.
    const seatRange = seatRangeLabel(ticket.groupSeats);
    if (seatRange) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(...MUTED);
      doc.setCharSpace(0.3);
      doc.text(wrap(doc, pdfSafe(`SEATS ${seatRange}`), perfX - lx - 6, 1), lx, y + 29.5);
      doc.setCharSpace(0);
    }

    label(doc, 'BOOKING ID', lx, y + 36);
    label(doc, 'ISSUED TO', lx + 36, y + 36);
    doc.setFont('courier', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(...INK);
    doc.text(ref, lx, y + 42);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    const holder = wrap(doc, pdfSafe(purchaserEmail), 62, 2);
    doc.text(holder, lx + 36, y + 41.5, { lineHeightFactor: 1.2 });

    // A group part-way in says so, so the person holding it knows the pass is still live.
    const partial = isGroup(ticket.groupSize) && ticket.status !== 'CHECKED_IN' && (ticket.admitted || 0) > 0;
    // A refunded pass — or one upgraded away — had no branch here and fell through to a green
    // "VALID FOR ENTRY" beside a QR the gate rejects. Documents are normally built without these
    // passes at all; this is the backstop for the paths that do include them.
    const status = ticket.status === 'REFUNDED'
      ? { text: 'NO LONGER VALID', color: RED }
      : ticket.status === 'CHECKED_IN'
        ? { text: 'ALREADY CHECKED IN', color: AMBER }
        : partial
          ? { text: `${ticket.admitted} OF ${groupSizeOf(ticket.groupSize)} ADMITTED`, color: AMBER }
          : ticket.free
            ? { text: `VALID FOR ENTRY - ${complimentary ? 'ADMIN GENERATED' : 'COMPLIMENTARY'}`, color: GREEN }
            : { text: 'VALID FOR ENTRY', color: GREEN };
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setCharSpace(0.4);
    const badgeW = spacedWidth(doc, status.text, 0.4) + 11.5;
    doc.setFillColor(...status.color);
    doc.roundedRect(lx, y + 52, badgeW, 6.5, 3.25, 3.25, 'F');
    doc.setTextColor(255, 255, 255);
    doc.text(status.text, lx + 5.5, y + 56.3);
    doc.setCharSpace(0);

    // QR
    const scanUrl = buildScanUrl(baseUrl, bookingId, ticket.ticketNumber, signTicket?.(bookingId, ticket.ticketNumber));
    const qr = await QRCode.toDataURL(scanUrl, { margin: 1, width: 480, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });
    const qrSize = 46;
    const qrX = perfX + (M + CW - perfX - qrSize) / 2;
    doc.setFillColor(255, 255, 255);
    doc.roundedRect(qrX - 2, y + 6, qrSize + 4, qrSize + 4, 2, 2, 'F');
    doc.addImage(qr, 'PNG', qrX, y + 8, qrSize, qrSize);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(...INK);
    doc.setCharSpace(0.5);
    doc.text('SCAN AT ENTRY', qrX + qrSize / 2, y + 58.5, { align: 'center' });
    doc.setCharSpace(0);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    doc.setTextColor(...MUTED);
    doc.text(isGroup(ticket.groupSize) ? `One scan admits all ${groupSizeOf(ticket.groupSize)}` : 'One scan, one person', qrX + qrSize / 2, y + 62.5, { align: 'center' });

    y += cardH + 11;

    // Good to know: the standing rules, then this event's own points.
    //
    // The rules above are true of every show. What is not is the thing a ticket holder
    // actually needs on the night - when entry starts, what the door policy is - and that only
    // exists in the description the admin wrote, so it is printed here too.
    //
    // The font is set before anything is measured. wrap() asks the document how wide a string
    // is and the document answers for whatever font happens to be current, so measuring under
    // the label's bold 7pt would size every line wrongly.
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);

    const rules = isGroup(ticket.groupSize)
      ? RULES.map((r, i) => (i === 1 ? `Group ticket: admits ${groupSizeOf(ticket.groupSize)} people on one scan. Non-refundable, non-transferable.` : r))
      : RULES;
    const points = [...rules, ...ticketNotes(event?.description).map(pdfSafe).filter(Boolean)];

    // Unlike the hand-written rules, an event's points are free text and will wrap. Carry-over
    // lines are indented so they hang under the sentence rather than under its number.
    const bodyLines: { text: string; x: number }[] = [];
    points.forEach((point, i) => {
      const [first, ...rest] = wrap(doc, `${i + 1}.  ${point}`, CW - 12, 3);
      bodyLines.push({ text: first, x: M + 6 });
      for (const carried of rest) bodyLines.push({ text: carried, x: M + 12.5 });
    });

    // The last guard: whatever was written, the box stops short of the footer rule at 281.
    const room = Math.max(0, Math.floor((273 - y - 12) / 6));
    const shown = bodyLines.slice(0, room);

    const boxH = 12 + shown.length * 6;
    doc.setFillColor(...PANEL);
    doc.setDrawColor(...LINE);
    doc.setLineWidth(0.3);
    doc.roundedRect(M, y, CW, boxH, 2.5, 2.5, 'FD');
    label(doc, 'GOOD TO KNOW', M + 6, y + 8);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    doc.setTextColor(55, 65, 81);
    shown.forEach((line, i) => doc.text(line.text, line.x, y + 15 + i * 6));

    footer(doc, ref, index + 1, totalPages);
  }

  // ---- payment summary (sold bookings only) ---------------------------------------------------------
  // A comp has no receipt: see `complimentary` on TicketPdfInput. The pass pages above and the
  // terms below are the whole document, and the footer already counts the pages correctly.
  if (!complimentary) {
    doc.addPage();
    header(doc, logoBase64, 'RECEIPT', `Booking ${ref}`);
    const receipt = buildReceipt(tickets, pointsApplied, payment?.totalPaidPaise, payment?.extraCharge ?? 0);

    let y = 56;
    label(doc, 'EVENT', M, y);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.setTextColor(...INK);
    const evLines = wrap(doc, title, CW, 2);
    doc.text(evLines, M, y + 7, { lineHeightFactor: 1.2 });
    y += 7 + evLines.length * 6.5;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.setTextColor(...MUTED);
    doc.text(`${dateText}   |   ${timeText}`, M, y + 2);
    const recVenue = wrap(doc, venue, CW, 2);
    doc.text(recVenue, M, y + 8, { lineHeightFactor: 1.25 });
    y += 8 + recVenue.length * 5 + 10;

    // table header
    doc.setFillColor(...INK);
    doc.rect(M, y, CW, 9, 'F');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(255, 255, 255);
    doc.setCharSpace(0.4);
    doc.text('PASS', M + 4, y + 5.9);
    doc.text('QTY', M + 106, y + 5.9, { align: 'center' });
    doc.text('RATE', M + 140, y + 5.9, { align: 'right' });
    doc.text('AMOUNT', M + CW - 4, y + 5.9, { align: 'right' });
    doc.setCharSpace(0);
    y += 9;

    doc.setFontSize(10);
    receipt.lines.forEach((l, i) => {
      if (i % 2 === 1) {
        doc.setFillColor(...PANEL);
        doc.rect(M, y, CW, 9, 'F');
      }
      doc.setFont('helvetica', 'bold');
      doc.setTextColor(...INK);
      doc.text(pdfSafe(l.name).toUpperCase(), M + 4, y + 6);
      doc.setFont('helvetica', 'normal');
      doc.text(String(l.qty), M + 106, y + 6, { align: 'center' });
      doc.text(formatRupees(l.unitPrice), M + 140, y + 6, { align: 'right' });
      doc.text(formatRupees(l.amount), M + CW - 4, y + 6, { align: 'right' });
      y += 9;
    });
    doc.setDrawColor(...LINE);
    doc.setLineWidth(0.3);
    doc.line(M, y, W - M, y);
    y += 4;

    const row = (text: string, amount: string, color: [number, number, number] = INK) => {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      doc.setTextColor(...MUTED);
      doc.text(text, M + 100, y + 5, { align: 'left' });
      doc.setTextColor(...color);
      doc.text(amount, M + CW - 4, y + 5, { align: 'right' });
      y += 8;
    };
    row('Subtotal', formatRupees(receipt.subtotal));
    if (receipt.pointsApplied > 0) row('Tribe Points applied', `- ${formatRupees(receipt.pointsApplied)}`, GREEN);
    // Only ever set when the buyer paid below list — a discounted or waived upgrade, or a member
    // rate. Without it the page ended on a total smaller than the subtotal above it.
    if (receipt.adjustment > 0) row('Discount applied', `- ${formatRupees(receipt.adjustment)}`, GREEN);
    // Added at the counter, so it is named rather than left inside the gateway's line.
    if (receipt.extraCharge > 0) row('Additional charge', `+ ${formatRupees(receipt.extraCharge)}`);
    row('Convenience fee (2.36%)', formatRupees(receipt.fee));

    y += 2;
    doc.setFillColor(...PANEL);
    doc.setDrawColor(...LINE);
    doc.roundedRect(M + 96, y, CW - 96, 15, 2.5, 2.5, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(...INK);
    doc.setCharSpace(0.5);
    doc.text('TOTAL PAID', M + 102, y + 9.4);
    doc.setCharSpace(0);
    doc.setFontSize(14);
    doc.setTextColor(...RED);
    doc.text(formatRupees(receipt.total), M + CW - 4, y + 10, { align: 'right' });
    y += 28;

    // payment details
    label(doc, 'PAYMENT DETAILS', M, y);
    y += 5;
    doc.setDrawColor(...LINE);
    doc.line(M, y, W - M, y);
    const detail = (k: string, v: string | null | undefined, x: number, yy: number) => {
      if (!v) return;
      label(doc, k, x, yy);
      doc.setFont('courier', 'bold');
      doc.setFontSize(9.5);
      doc.setTextColor(...INK);
      doc.text(pdfSafe(v), x, yy + 5.5);
    };
    detail('ORDER ID', payment?.orderId, M, y + 8);
    detail('PAYMENT ID', payment?.paymentId, M + 90, y + 8);
    label(doc, 'PAID ON', M, y + 24);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(...INK);
    doc.text(issued || '-', M, y + 29.5);
    label(doc, 'PURCHASER', M + 90, y + 24);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(...INK);
    doc.text(wrap(doc, pdfSafe(purchaserEmail), 80, 1), M + 90, y + 29.5);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...MUTED);
    doc.text('This receipt confirms your booking. The convenience fee covers payment-gateway charges and applicable taxes.', M, y + 44);

    footer(doc, ref, totalPages - 1, totalPages);
  }

  // ---- terms and conditions ---------------------------------------------------------------------------
  // The same list, word for word, that the buyer ticked to accept before the box office opened
  // (lib/events/terms.ts). Printing a second, hand-maintained copy here is how the pass ends up
  // contradicting what somebody actually agreed to - which is the version that loses an
  // argument at the door.
  doc.addPage();
  header(doc, logoBase64, 'TERMS & CONDITIONS', `Booking ${ref}`);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(...MUTED);
  // Nobody purchased a comp, so it cannot say they did - and the terms still bind whoever walks
  // in on it. The list itself is untouched: only the sentence introducing it changes.
  doc.text(
    complimentary
      ? 'These passes are issued subject to the following. Please read them before you travel.'
      : 'By purchasing this ticket you accepted the following. Please read them before you travel.',
    M,
    54,
  );

  let ty = 64;
  TERMS.forEach((term, i) => {
    const lines = wrap(doc, pdfSafe(term), CW - 11, 3);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(...RED);
    doc.text(termsNumber(i), M, ty);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...INK);
    doc.text(lines, M + 11, ty, { lineHeightFactor: 1.3 });
    ty += lines.length * 4.8 + 4.4;
  });

  ty += 4;
  doc.setFillColor(...PANEL);
  doc.setDrawColor(...LINE);
  doc.setLineWidth(0.3);
  doc.roundedRect(M, ty, CW, 22, 2.5, 2.5, 'FD');
  label(doc, 'AT THE GATE', M + 6, ty + 8);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(55, 65, 81);
  doc.text('Show the QR code on the pass pages of this PDF. A screenshot is fine - it does not have to be printed.', M + 6, ty + 15);

  ty += 30;
  doc.setFillColor(...PANEL);
  doc.setDrawColor(...LINE);
  doc.roundedRect(M, ty, CW, 24, 2.5, 2.5, 'FD');
  label(doc, 'ANY QUESTIONS', M + 6, ty + 8);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10);
  doc.setTextColor(...INK);
  doc.text(SUPPORT_PHONE, M + 6, ty + 16);
  // Measured while the bold face is still set — getTextWidth reads the CURRENT font, so moving
  // this below the setFont would lay the email over the end of the number.
  const phoneWidth = doc.getTextWidth(SUPPORT_PHONE);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(55, 65, 81);
  doc.text(`or email ${SUPPORT_EMAIL}`, M + 6 + phoneWidth + 5, ty + 16);

  footer(doc, ref, totalPages, totalPages);
  return doc;
}

/** Builds the e-ticket PDF and returns it base64-encoded (what the email attaches). */
/**
 * The passes a document should show: the live ones.
 *
 * This document is what goes out on WhatsApp and on every resend, so a pass that was refunded or
 * upgraded away must not sit beside the live ones — it carries a QR the gate refuses, and
 * somebody will present it. If dropping them would leave nothing at all, everything is kept
 * instead: a document with no passes is worse than one whose badges say they are dead.
 */
export function pdfPasses<T extends { status?: string }>(tickets: readonly T[]): T[] {
  const live = tickets.filter((t) => t.status !== 'REFUNDED');
  return live.length ? live : [...tickets];
}

export async function generateTicketPdf(input: TicketPdfInput): Promise<string> {
  const doc = await buildTicketPdf(input);
  return doc.output('datauristring').split(',')[1];
}
