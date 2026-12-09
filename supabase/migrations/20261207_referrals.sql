-- Referral QR codes: a business displays a QR, somebody scans it and buys, the business earns
-- a cut.
--
-- The whole design turns on one decision: WHERE DOES THE CODE COME FROM AT CHECKOUT.
--
-- The obvious answer is "the browser sends it", and it is wrong. A referral code that arrives
-- in the request body is a number anyone can type, and it is attached to money we later pay
-- out. So the browser never sends it. /r/<code> sets an HttpOnly cookie, and the order route
-- reads that cookie server-side and resolves the partner and the rate here. The browser's only
-- involvement is holding an opaque cookie it cannot usefully forge.
--
-- The second decision: THERE IS NO LEDGER OF EARNINGS. Commission is derived, every time it is
-- asked for, from payment_orders — which already knows whether an order was fulfilled, whether
-- it was refunded, and how much of it came back. A separate earnings table would have to be
-- kept in step with all three of those, and the day it drifted we would be paying a business
-- for tickets that were refunded. What IS stored is the rate and the base AT THE MOMENT OF
-- SALE (on payment_orders, below), because those are the two things that must not change
-- retroactively when somebody edits a deal.
--
-- Consequently a refund needs no code here at all: applyRefund already moves status off
-- FULFILLED and fills refunded_amount_paise, so the money drops out of the payout report by
-- itself. That is the main reason this migration adds nothing to the fulfilment path.
--
-- Safe to run more than once.

begin;

-- 1. The businesses ---------------------------------------------------------------------------
-- Who we pay. Kept apart from the QR codes because one business can carry a QR for every event
-- we run, and their bank details should not be re-entered each time.
create table if not exists public.referral_partners (
  id             uuid primary key default gen_random_uuid(),
  business_name  text not null check (length(btrim(business_name)) between 2 and 120),
  -- Who to call when a payout bounces. All optional: a handshake deal with a cafe owner should
  -- not be blocked on collecting a GST number.
  contact_name   text,
  contact_phone  text,
  contact_email  text,
  -- Free text on purpose. "UPI rohit@okaxis" and a full account number are both valid answers
  -- and neither is worth a schema.
  payout_details text,
  note           text,
  active         boolean not null default true,
  created_by     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- Two businesses with the same name is almost always the same business entered twice.
create unique index if not exists referral_partners_name_idx
  on public.referral_partners (lower(btrim(business_name)));

-- 2. The QR codes -----------------------------------------------------------------------------
-- One row per printed QR: this business, this event, this rate. A business promoting three
-- events has three rows and three QRs, which is what makes a per-event rate possible.
create table if not exists public.referral_links (
  id          uuid primary key default gen_random_uuid(),
  partner_id  uuid not null references public.referral_partners (id) on delete cascade,

  -- Upper case, like coupon codes, and for the same reason: this ends up in a URL that a human
  -- may read off a poster and type by hand. The constraint is what stops a lower-case row
  -- arriving by another route and then never matching a lookup.
  code        text not null unique
                check (code = upper(code) and code ~ '^[A-Z0-9][A-Z0-9_-]{2,23}$'),

  -- A MongoDB ObjectId string. Events live in Mongo (see getEventSnapshot), so this cannot be a
  -- foreign key — the same compromise coupons.event_id already makes.
  --
  -- NOT NULL, deliberately, unlike coupons. A QR is handed to a business for a named show at an
  -- agreed rate; a code that silently earned on every future event is how you end up paying 10%
  -- on a show nobody agreed to.
  event_id    text not null check (length(btrim(event_id)) > 0),

  -- Percent of the commission base. Capped at 50 rather than 100: above half the ticket price
  -- this is not a referral deal any more, and a fat-fingered 90 that nobody notices until payout
  -- day is a worse outcome than being told to use two codes.
  commission_percent numeric(5, 2) not null
                check (commission_percent > 0 and commission_percent <= 50),

  active      boolean not null default true,

  -- How many times the QR was scanned, including people who never bought. Only moved by
  -- record_referral_scan. This is the denominator the business will ask about: 400 scans and
  -- 9 sales is a conversation about the poster's position, not about the rate.
  scans       integer not null default 0 check (scans >= 0),
  last_scan_at timestamptz,

  label       text,
  created_by  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),

  -- One QR per business per event. A second one would split the same business's earnings across
  -- two rows and two payout lines for no reason.
  constraint referral_links_partner_event_unique unique (partner_id, event_id)
);

create index if not exists referral_links_event_idx on public.referral_links (event_id) where active;
create index if not exists referral_links_partner_idx on public.referral_links (partner_id);

-- 3. What the sale remembers ------------------------------------------------------------------
-- Added to payment_orders rather than kept in a table of their own, because they have to be
-- written in the SAME insert as the order. A second write could fail after the order exists,
-- and an attributed sale that lost its attribution is indistinguishable from an ordinary sale.
--
-- All four are written once, at checkout, and never updated.
alter table public.payment_orders
  add column if not exists referral_link_id uuid references public.referral_links (id) on delete set null,
  -- The code as it was at the time. Kept beside the id so a payout report still reads correctly
  -- after a link is deleted, which `on delete set null` above would otherwise erase.
  add column if not exists referral_code text,
  -- THE SNAPSHOT THAT MATTERS. Raising a partner's rate next month must not change what we owe
  -- for a ticket sold today, exactly as is_member_at_order fixes the member discount.
  add column if not exists referral_percent numeric(5, 2),
  -- The commission base: ticket value after the member discount and any coupon, BEFORE loyalty
  -- points, excluding the gateway fee.
  --
  -- Points are excluded from the deduction on purpose. They are a liability we chose to issue,
  -- not a discount the business caused, so a buyer spending points must not cut the business's
  -- commission. Stored rather than recomputed because it cannot be derived later: base_amount
  -- is already net of points and the category prices it came from will have moved.
  add column if not exists referral_base numeric(10, 2);

-- Partial: the overwhelming majority of orders have no referral and should not be in this index.
create index if not exists payment_orders_referral_idx
  on public.payment_orders (referral_link_id)
  where referral_link_id is not null;

-- 4. Payouts ----------------------------------------------------------------------------------
-- One row per actual payment made to a business. This exists because "have we paid them yet" is
-- the one fact the derived report genuinely cannot work out for itself.
create table if not exists public.referral_payouts (
  id          uuid primary key default gen_random_uuid(),
  partner_id  uuid not null references public.referral_partners (id) on delete cascade,
  -- Rupees actually sent, which is NOT always the computed total: deals get rounded, disputed,
  -- or settled in part. The commission figure is what we think is owed; this is what was paid.
  amount      numeric(12, 2) not null check (amount >= 0),
  method      text,
  reference   text,
  note        text,
  paid_at     timestamptz not null default now(),
  paid_by     text,
  created_at  timestamptz not null default now()
);

create index if not exists referral_payouts_partner_idx on public.referral_payouts (partner_id, paid_at desc);

-- Which orders a payout settled. A join table rather than a column on payment_orders, so that
-- once an order is sold it is never written to again by this feature — the payout side cannot
-- corrupt the sale side even if it tries.
create table if not exists public.referral_payout_items (
  payout_id         uuid not null references public.referral_payouts (id) on delete cascade,
  razorpay_order_id text not null,
  -- What this order contributed to that payout, as computed on the day. Frozen for the same
  -- reason referral_percent is: the report recomputes from live data, and a settled line must
  -- not drift away from the figure somebody actually approved.
  commission        numeric(10, 2) not null default 0,
  -- An order can only ever be settled once. This is the constraint that makes double-paying a
  -- business impossible rather than merely unlikely.
  primary key (razorpay_order_id)
);

create index if not exists referral_payout_items_payout_idx on public.referral_payout_items (payout_id);

-- 5. Counting a scan --------------------------------------------------------------------------
-- Why a function and not an update from the application: the scan count is a hot read-modify-
-- write on one row during a sale. Done in the application it loses counts; done here it is a
-- single atomic statement.
--
-- Returns the row so /r/<code> gets the partner, the event and the rate from the same call it
-- uses to count the scan — one round trip on a path a human is waiting on.
--
-- An unknown or switched-off code returns NO ROWS rather than raising. A QR on a poster outlives
-- the deal that created it; somebody scanning last month's sticker should quietly land on the
-- site, not meet an error.
create or replace function public.record_referral_scan(p_code text)
returns table (
  link_id            uuid,
  partner_id         uuid,
  business_name      text,
  event_id           text,
  commission_percent numeric,
  code               text
)
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  return query
  update public.referral_links l
     set scans = l.scans + 1,
         last_scan_at = now()
   where l.code = upper(btrim(p_code))
     and l.active
     -- A switched-off business switches off all of its QRs at once, without having to
     -- deactivate each one.
     and exists (
       select 1 from public.referral_partners p
        where p.id = l.partner_id and p.active
     )
  returning
    l.id,
    l.partner_id,
    (select p.business_name from public.referral_partners p where p.id = l.partner_id),
    l.event_id,
    l.commission_percent,
    l.code;
end;
$function$;

-- 4b. Binding a scan to an account ------------------------------------------------------------
-- The cookie alone loses the credit the moment somebody changes device: scan on the phone at
-- the counter, pay on the laptop at home, and the business gets nothing.
--
-- It cannot be solved at scan time, because a person scanning a QR is ANONYMOUS — there is no
-- account yet to record anything against. So the scan is CLAIMED at the first moment we know
-- who they are: either they were already signed in when they scanned, or they sign in
-- afterwards on that device. From then on the attribution hangs off the account and the device
-- stops mattering.
--
-- Keyed on (user_id, event_id) rather than user alone, because a QR is agreed per event. One
-- person may hold a claim from a different business on every show we run.
create table if not exists public.referral_claims (
  user_id    uuid not null,
  event_id   text not null,
  link_id    uuid not null references public.referral_links (id) on delete cascade,
  -- When the scan that earned this claim happened. The age test at checkout reads this, so a
  -- claim cannot quietly earn for ever.
  claimed_at timestamptz not null default now(),
  -- When we last TOLD this person which business referred them ("Referred by Mocha House").
  --
  -- Purely cosmetic, and nullable because most claims have never been greeted. It lives here
  -- rather than in a table of its own because there is exactly one thing to remember per claim,
  -- and because it has to reset when the claim moves to a different business -- see
  -- claim_referral below, which nulls it when the link changes so the next greeting names the
  -- shop that actually gets paid.
  acknowledged_at timestamptz,
  -- Last scan wins: a second scan by the same person for the same event replaces the first,
  -- because the QR in front of them when they decided to buy is the one that sold the ticket.
  primary key (user_id, event_id)
);

create index if not exists referral_claims_link_idx on public.referral_claims (link_id);

-- Stated separately as well as in the create block above, so this migration still adds the
-- column on a database where an earlier run already created the table without it.
alter table public.referral_claims add column if not exists acknowledged_at timestamptz;

-- 4c. Making a claim --------------------------------------------------------------------------
-- Resolves the code the same way checkout does — live QR, live business, right event — and only
-- then records it. A dead code claims nothing, so a stale cookie cannot bind an account to a
-- deal that has ended.
--
-- Returns the link id claimed, or null. Safe to call repeatedly: the same code re-claimed just
-- refreshes claimed_at, which is correct, because they did scan it again.
create or replace function public.claim_referral(
  p_user_id  uuid,
  p_code     text,
  p_event_id text
)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  found uuid;
begin
  if p_user_id is null then return null; end if;

  select l.id into found
    from public.referral_links l
    join public.referral_partners p on p.id = l.partner_id
   where l.code = upper(btrim(p_code))
     and l.event_id = p_event_id
     and l.active
     and p.active
   limit 1;

  if found is null then return null; end if;

  insert into public.referral_claims (user_id, event_id, link_id, claimed_at)
  values (p_user_id, p_event_id, found, now())
  on conflict (user_id, event_id)
  do update set link_id = excluded.link_id,
                claimed_at = excluded.claimed_at,
                -- Re-scanning the SAME QR does not re-greet anybody. Scanning a DIFFERENT
                -- business's QR does, because they are about to be credited to somebody new,
                -- and a greeting still naming the old shop would be telling them a lie.
                acknowledged_at = case
                  when referral_claims.link_id = excluded.link_id then referral_claims.acknowledged_at
                  else null
                end;

  return found;
end;
$function$;

-- 4d. Reading a claim at checkout -------------------------------------------------------------
-- Same answer shape as resolve_referral_link, so the application can treat the two
-- interchangeably and prefer whichever scan was more recent.
--
-- Re-checks that the QR and the business are STILL live, rather than trusting the claim row: a
-- deal that ended last week must not keep earning just because somebody scanned it before it
-- did. `claimed_at` is also re-tested here, so the window is enforced in the database and not
-- left to a cookie's expiry, which is only ever advisory.
create or replace function public.resolve_referral_claim(
  p_user_id    uuid,
  p_event_id   text,
  p_max_age_seconds integer
)
returns table (
  link_id            uuid,
  partner_id         uuid,
  code               text,
  commission_percent numeric,
  claimed_at         timestamptz,
  -- Carried so the page can say "Referred by Mocha House" from the SAME row that decides the
  -- commission. Resolved separately, the badge could name one shop while another got paid.
  business_name      text,
  acknowledged_at    timestamptz
)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select l.id, l.partner_id, l.code, l.commission_percent, c.claimed_at,
         p.business_name, c.acknowledged_at
    from public.referral_claims c
    join public.referral_links l on l.id = c.link_id
    join public.referral_partners p on p.id = l.partner_id
   where c.user_id = p_user_id
     and c.event_id = p_event_id
     and l.active
     and p.active
     and c.claimed_at > now() - make_interval(secs => greatest(0, p_max_age_seconds))
   limit 1;
$function$;

-- 5b. Resolving a code at checkout ------------------------------------------------------------
-- The order route's question, asked once: "is this cookie's code a live deal for THIS event,
-- and if so at what rate?"
--
-- A function rather than a PostgREST query with an embedded join. The join version works right
-- up until PostgREST's schema cache has not yet noticed the new foreign key, at which point it
-- errors — and since a referral must never break a sale, the error is swallowed and NOTHING is
-- ever credited. A silent, total failure that looks exactly like "nobody scanned the QR".
-- Resolving it here depends on no relationship inference at all.
--
-- Returns no rows for an unknown code, a switched-off QR, a switched-off business, or the wrong
-- event. The event is matched HERE, not trusted from the caller: a cookie outlives a visit, and
-- a QR agreed for a ₹300 show must not earn on a ₹5,000 one.
create or replace function public.resolve_referral_link(p_code text, p_event_id text)
returns table (
  link_id            uuid,
  partner_id         uuid,
  code               text,
  commission_percent numeric,
  -- As on resolve_referral_claim: the name travels with the rate, so what the buyer is shown
  -- and what the business is paid can never come from two different answers.
  business_name      text
)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select l.id, l.partner_id, l.code, l.commission_percent, p.business_name
    from public.referral_links l
    join public.referral_partners p on p.id = l.partner_id
   where l.code = upper(btrim(p_code))
     and l.event_id = p_event_id
     and l.active
     and p.active
   limit 1;
$function$;

-- 5c. The middle of the funnel --------------------------------------------------------------
-- Scans are counted on referral_links, and sales are counted from payment_orders, which leaves
-- a hole in the middle: how many of those scans turned into a person we can actually attribute?
--
-- That number is the honest one to show a shop owner. "412 scans, 9 sales" invites the reply
-- that our tracking must be broken; "412 scans, 23 signed in, 9 bought" is a conversation about
-- the poster. It is also the number that makes paying on ATTRIBUTED sales defensible, because
-- the business can see the step where the drop-off happens.
--
-- Counted, not stored. One row per claim already exists; a running total would be a second
-- thing to keep in step.
create or replace function public.referral_claim_counts()
returns table (
  link_id uuid,
  claims  bigint
)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select c.link_id, count(*)::bigint
    from public.referral_claims c
   group by c.link_id;
$function$;

-- 6. Locking it down --------------------------------------------------------------------------
-- RLS on, no policies, grants revoked. Every one of these tables is touched only by the service
-- role (the admin API and the order route, both via supabaseAdmin(), which bypasses RLS), so
-- this changes no application behaviour.
--
-- It is not theoretical. The anon key ships in the browser bundle, and Supabase grants anon full
-- DML on public tables by default — the hole 20261103_lock_schema_markers.sql was written to
-- close. Left open here, anyone on the internet could set their own commission_percent to 50,
-- insert a payout, or read every partner's bank details.
alter table public.referral_partners    enable row level security;
alter table public.referral_links       enable row level security;
alter table public.referral_payouts     enable row level security;
alter table public.referral_payout_items enable row level security;
alter table public.referral_claims      enable row level security;

revoke all on table public.referral_partners     from anon, authenticated;
revoke all on table public.referral_links        from anon, authenticated;
revoke all on table public.referral_payouts      from anon, authenticated;
revoke all on table public.referral_payout_items from anon, authenticated;
-- Claims especially: writable by the browser roles, anyone could bind their own account to the
-- most generous deal on the site, or read which business referred which customer.
revoke all on table public.referral_claims       from anon, authenticated;

-- Both functions are security definer, so a grant here would let the browser-side roles inflate
-- any code's scan count, or enumerate every live deal and its rate. Both callers (/r/<code> and
-- the order route) run on the server with the service role.
revoke all on function public.record_referral_scan(text) from anon, authenticated;
revoke all on function public.resolve_referral_link(text, text) from anon, authenticated;
-- claim_referral takes a user id as an argument, so a grant here would let any signed-in
-- account write a claim for somebody ELSE. Server-side callers pass the id from the session.
revoke all on function public.claim_referral(uuid, text, text) from anon, authenticated;
revoke all on function public.resolve_referral_claim(uuid, text, integer) from anon, authenticated;
-- Scan and sign-in counts for every live deal, in one call. Admin-screen numbers, not public ones.
revoke all on function public.referral_claim_counts() from anon, authenticated;

-- 7. Marker -----------------------------------------------------------------------------------
-- Recorded for the admin health screen only. Deliberately NOT added to REQUIRED_MARKER in
-- lib/payments/schema-check.ts: that constant gates every ticket sale, and referral attribution
-- is a bookkeeping nicety. A missing referrals table must cost us one unattributed sale, never
-- the sale itself — which is why every referral call site is wrapped in its own try/catch.
insert into public.app_schema_markers (name) values ('referrals_v1')
  on conflict (name) do update set applied_at = now();

commit;

-- Verify:
--   select code, commission_percent, scans from referral_links;
--   select count(*) from payment_orders where referral_link_id is not null;
--   select l.code, l.scans, count(c.user_id) as signed_in
--     from referral_links l left join referral_claims c on c.link_id = l.id group by l.code, l.scans;
--   select relname, relrowsecurity from pg_class
--    where relname like 'referral%' and relnamespace = 'public'::regnamespace;
