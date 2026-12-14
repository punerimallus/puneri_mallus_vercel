-- Complimentary passes: record what happened to the WhatsApp copy.
--
-- The guest's phone number was already collected and stored (comp_ticket_grants.guest_phone),
-- but nothing ever sent to it: the only WhatsApp sender took a payment_orders row, and a comp
-- deliberately has none. The passes now go out on WhatsApp as well as email, and this is where
-- the outcome is kept.
--
-- Why record it at all, when the email status is already on the booking: a comp is the one pass
-- nobody paid for, which makes it the one nobody chases. If a sponsor's passes silently failed
-- to arrive, the first anyone hears of it is at the door. A status column turns that into
-- something the box office can show before the night.
--
-- whatsapp_to is stored separately from guest_phone on purpose. guest_phone is what the admin
-- typed; whatsapp_to is the digits-only international number we actually sent to. Keeping both
-- means a message that went to the wrong person can be traced to the typo that caused it.
--
-- Additive and idempotent: existing grants keep working with every column null, which reads
-- correctly as "no WhatsApp was attempted".

begin;

alter table public.comp_ticket_grants
  add column if not exists whatsapp_to         text,
  add column if not exists whatsapp_status     text,
  add column if not exists whatsapp_message_id text,
  add column if not exists whatsapp_error      text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'comp_ticket_grants_whatsapp_status_check'
  ) then
    alter table public.comp_ticket_grants
      add constraint comp_ticket_grants_whatsapp_status_check
      check (whatsapp_status is null or whatsapp_status in ('SENT', 'FAILED', 'SKIPPED'));
  end if;
end $$;

-- RLS is already on with no policies and no grants to anon/authenticated, so these columns are
-- service-role only like the rest of the guest list. Nothing to add here; this comment exists so
-- the next person does not go looking for a missing policy.

insert into public.app_schema_markers (name) values ('comp_whatsapp_v1')
  on conflict (name) do update set applied_at = now();

commit;

-- Afterwards:
--   select column_name from information_schema.columns
--    where table_name = 'comp_ticket_grants' and column_name like 'whatsapp%';   -- 4 rows
--   select name from public.app_schema_markers where name = 'comp_whatsapp_v1';  -- 1 row
