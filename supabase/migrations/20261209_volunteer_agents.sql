-- Volunteer agents: a trusted volunteer sells a pass to somebody standing in front of them,
-- pays for it themselves, and the pass is emailed to the attendee.
--
-- The thing to understand about this migration is how LITTLE it does. An agent sale goes down
-- exactly the same road as a public sale: the same quote, the same reserve_order_inventory, the
-- same Razorpay order, the same fulfilment and the same emails. Nothing here forks that path.
--
-- That is deliberate, and it is the whole design. A second way to sell a ticket would be a
-- second thing that has to agree with reserve_order_inventory about what a held seat is, and
-- the day the two disagreed we would oversell an event. So the agent desk is a different SCREEN
-- in front of the same machinery, not a different machine. All this adds is:
--
--   1. a second staff role, so an agent is not also a gate scanner
--   2. three nullable columns recording who sold it and who it was for
--
-- The per-account purchase cap needed NO change at all: reserve_order_inventory already takes
-- it as an argument (p_max_single / p_max_bundles), so an agent sale simply passes a figure that
-- cannot be reached. Real seat availability is untouched, so an agent can never oversell.
--
-- Safe to run more than once.

begin;

-- 1. A second volunteer role ------------------------------------------------------------------
-- SCANNER admits people at the door. AGENT sells passes at a desk. Separate on purpose: selling
-- takes money and admitting does not, so nobody should acquire one by being given the other.
alter table public.event_staff drop constraint if exists event_staff_role_check;
alter table public.event_staff add constraint event_staff_role_check check (role in ('SCANNER', 'AGENT'));

-- The old index was (lower(email), coalesce(event_id,'*')) — one row per person per scope,
-- whatever their role. That would have made it impossible for the same volunteer to scan at the
-- door AND sell at a desk, which at a small event is one person doing both jobs.
--
-- Widening a unique index never rejects a row the narrower one accepted, so no existing entry
-- can fail this, and both run inside this transaction so there is no window with neither.
drop index if exists public.event_staff_email_scope_uq;
create unique index if not exists event_staff_email_scope_role_uq
  on public.event_staff (lower(email), coalesce(event_id, '*'), role);

-- 2. What an agent sale remembers -------------------------------------------------------------
-- On payment_orders rather than in a table of their own, for the same reason the referral
-- columns are: they have to be written in the SAME insert as the order. A second write could
-- fail after the order exists, and an agent sale that lost track of its agent is indistinguish-
-- able from somebody buying passes for themselves.
--
-- All three are written once, at checkout, and never updated.
alter table public.payment_orders
  -- Who sold it. The agent's own sign-in address, taken from their SESSION and never from the
  -- request body: this is the audit trail for money handled by a volunteer, so it must not be
  -- something the browser can choose.
  add column if not exists agent_email text,
  -- Who it is for. Both are typed by the agent, and both are DELIVERY addresses, not notes:
  -- the passes are emailed to receipt_email and WhatsApped to attendee_phone. The name is what
  -- gives "which Anjali was that" an answer at a desk with a queue.
  add column if not exists attendee_name text,
  add column if not exists attendee_phone text;

-- Partial: all but a handful of orders are ordinary public sales and have no business here.
create index if not exists payment_orders_agent_idx
  on public.payment_orders (agent_email)
  where agent_email is not null;

-- 3. Marker -----------------------------------------------------------------------------------
-- Not added to REQUIRED_MARKER in lib/payments/schema-check.ts. That constant gates every
-- ticket sale on the site, and an agent desk is one extra till — if these columns are missing
-- the agent screen refuses to sell, which is correct, but the public box office must carry on.
insert into public.app_schema_markers (name) values ('volunteer_agents_v1')
  on conflict (name) do update set applied_at = now();

commit;

-- Verify:
--   select email, role, event_id, active from event_staff order by role, email;
--   select agent_email, count(*), sum(amount_paise)/100.0 as rupees
--     from payment_orders where agent_email is not null group by agent_email;
--   select indexdef from pg_indexes where tablename = 'event_staff';
