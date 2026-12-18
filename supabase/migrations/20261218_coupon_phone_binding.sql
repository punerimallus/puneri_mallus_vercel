-- Personal coupons: a code made out to ONE phone number.
--
-- An ordinary coupon is a bearer token — whoever has the code can spend it. That is right for a
-- radio ad and wrong for "₹500 off, for Priya". This adds one nullable column: null keeps the
-- old behaviour exactly, and ten digits means only the account that SIGNS IN with that number
-- may use it.
--
-- Why the number and not the account id: the account may not exist yet. A personal coupon is
-- handed out before the person has ever opened the site, and binding it to a row that is not
-- there until they sign in for the first time would mean the admin could not issue it. The
-- number is the one thing that is true about them before and after.
--
-- Why the check lives here AND in the application: this is the authority. The application
-- refuses first so the buyer hears it while typing, but the application is also where a future
-- call site will forget. Below is under the same row lock as the usage cap, so a coupon can
-- neither be over-spent nor spent by the wrong person however the request arrives.
--
-- Safe to run more than once. Safe to run BEFORE the matching deploy: the new parameter has a
-- default, so the running code's five-argument call still resolves and behaves as it does today
-- (no personal coupons exist yet, so there is nothing for it to under-enforce).

begin;

-- 1. The binding -------------------------------------------------------------------------------
alter table public.coupons add column if not exists phone_number text;

-- Ten digits, Indian mobile, or nothing. Stored bare so that every comparison is between two
-- strings of the same shape: the application normalises "+91 98901 22274" down to "9890122274"
-- with compPhone() before it ever gets here, and this constraint is what stops a row in any
-- other shape arriving by another route and then silently matching nobody.
do $$
begin
  alter table public.coupons
    add constraint coupons_phone_shape
    check (phone_number is null or phone_number ~ '^[6-9][0-9]{9}$');
exception
  when duplicate_object then null;
end $$;

-- Deliberately NOT unique. One person may hold several personal coupons — a goodwill code and a
-- sponsor code are different offers to the same guest — and a unique index here would refuse
-- the second one with a message about a database constraint.
create index if not exists coupons_phone_idx
  on public.coupons (phone_number) where phone_number is not null;

-- 2. Claiming, now with the binding ------------------------------------------------------------
-- Dropped and recreated rather than overloaded: two claim_coupon functions differing only by a
-- defaulted trailing argument is an ambiguous call for PostgREST, and the failure mode is every
-- checkout with a coupon erroring at once. The drop and the create are in one transaction, so
-- there is no window in which neither exists.
--
-- Raises, as before, so a refusal can never be read as a success:
--   COUPON_UNKNOWN            no such code
--   COUPON_INACTIVE           switched off by an admin
--   COUPON_EXPIRED            past its date
--   COUPON_WRONG_EVENT        not valid on this event
--   COUPON_EXHAUSTED          all its uses are gone
--   COUPON_ALREADY_USED:<n>   this account has had its <n> allowed uses
--   COUPON_NOT_YOURS          personal, and this is not the number it was issued to
drop function if exists public.claim_coupon(text, text, uuid, text, text);

create or replace function public.claim_coupon(
  p_code           text,
  p_reservation_id text,
  p_user_id        uuid,
  p_event_id       text,
  p_email          text default null,
  -- The TEN DIGITS of the account's login credential, or null when it signed in with a real
  -- address. Passed in rather than looked up here on purpose: the credential lives in
  -- auth.users, this function is security definer, and giving it a reason to read that table
  -- would widen it from "the coupon ledger" to "anything in auth". The caller derives it with
  -- credentialPhone() from the verified session and nothing else — never from a request body,
  -- and never from profiles.phone_number, which any user can set to any number they like.
  p_phone          text default null
)
returns public.coupons
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  c    public.coupons%rowtype;
  mine integer;
  -- p_phone reduced to the same ten digits the column holds. See the binding check below.
  p    text;
begin
  -- Idempotent: the same reservation claiming twice gets the same answer and takes no second use.
  if exists (select 1 from public.coupon_redemptions where reservation_id = p_reservation_id) then
    select * into c from public.coupons
     where id = (select coupon_id from public.coupon_redemptions where reservation_id = p_reservation_id);
    return c;
  end if;

  select * into c from public.coupons where code = upper(btrim(p_code)) for update;
  if not found then
    raise exception 'COUPON_UNKNOWN';
  end if;
  if not c.active then
    raise exception 'COUPON_INACTIVE';
  end if;
  if c.expires_at is not null and c.expires_at <= now() then
    raise exception 'COUPON_EXPIRED';
  end if;
  if c.event_id is not null and c.event_id is distinct from p_event_id then
    raise exception 'COUPON_WRONG_EVENT';
  end if;

  -- Whose it is, checked BEFORE the usage cap.
  --
  -- Order matters for a one-use personal coupon that its owner has already spent. Checking the
  -- cap first would tell a stranger who guessed the code "fully used up", which confirms the
  -- code is real; this way they are told it was never theirs, which is both true and the thing
  -- the owner needs to hear when they hit it from the wrong account.
  --
  -- `is distinct from` rather than `<>`: a null p_phone is an account that signed in with a real
  -- address, and it must be refused by a bound coupon, not slip through on null comparison.
  if c.phone_number is not null then
    -- The SAME reduction compPhone() performs in the application: strip everything that is not
    -- a digit, then drop a leading 91 from a twelve-digit number, because that is the same
    -- mobile with its country code still attached.
    --
    -- The application already normalises before calling, so in practice this agrees on the
    -- first line. It is done again here because this function is the authority and must not be
    -- correct only for its current caller: "+919890122274" and "9890122274" are one person, and
    -- a backstop that refused one of them would refuse the rightful owner.
    p := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');
    if length(p) = 12 and left(p, 2) = '91' then
      p := substr(p, 3);
    end if;

    if nullif(p, '') is distinct from c.phone_number then
      raise exception 'COUPON_NOT_YOURS';
    end if;
  end if;

  if c.max_uses is not null and c.uses >= c.max_uses then
    raise exception 'COUPON_EXHAUSTED';
  end if;

  if p_user_id is not null then
    select count(*) into mine from public.coupon_redemptions
     where coupon_id = c.id and user_id = p_user_id;
    if mine >= c.per_account_uses then
      raise exception 'COUPON_ALREADY_USED:%', c.per_account_uses;
    end if;
  end if;

  insert into public.coupon_redemptions (coupon_id, reservation_id, user_id, email, event_id)
  values (c.id, p_reservation_id, p_user_id, p_email, p_event_id);

  update public.coupons set uses = uses + 1, updated_at = now() where id = c.id
  returning * into c;

  return c;
end $function$;

-- 3. Locked down again --------------------------------------------------------------------------
-- A dropped function takes its grants with it, so these are not ceremony: without them the new
-- function would be executable by anon, and anon could then spend coupons directly.
revoke all on function public.claim_coupon(text, text, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.claim_coupon(text, text, uuid, text, text, text) to service_role;

insert into public.app_schema_markers (name) values ('coupon_phone_binding_v1')
  on conflict (name) do update set applied_at = now();

commit;

-- Afterwards:
--   select name from public.app_schema_markers where name = 'coupon_phone_binding_v1';  -- 1 row
--   select count(*) from public.coupons where phone_number is not null;                 -- 0
--   -- exactly one claim_coupon, taking six arguments:
--   select count(*) from pg_proc where proname = 'claim_coupon';                         -- 1
--   -- and nobody but service_role may run it:
--   select has_function_privilege('anon', 'public.claim_coupon(text,text,uuid,text,text,text)', 'execute');  -- false
