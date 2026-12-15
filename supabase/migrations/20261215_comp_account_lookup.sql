-- Finding the account a complimentary pass belongs to, by the address it was issued to.
--
-- THE BUG THIS FIXES: findCompGuestAccount looked the guest up in public.profiles, but a
-- person's identity lives in auth.users — profiles is a side table that a row can simply be
-- missing from. Five accounts on this database have no profiles row at all, four of them with
-- real email addresses, and not one of them could be found by the address they actually sign in
-- with. A comp issued to such a guest was left attached to nobody even though their account was
-- sitting right there, and the admin was told the passes were not linked.
--
-- WHY A FUNCTION AND NOT A QUERY: auth.users is not exposed through PostgREST, so the only ways
-- to read it from the app are this or auth.admin.listUsers(), which pages fifty at a time
-- through eleven hundred users to answer one question. This is a single indexed lookup.
--
-- WHY IT IS LOCKED DOWN: an email -> user id oracle is an account enumerator. Postgres grants
-- EXECUTE on new functions to PUBLIC by default, so that default is revoked explicitly and only
-- service_role — the server, never the browser — is granted it back. If you are reading this
-- because you want to call it from client code: don't. Move the call to a route handler.
--
-- Read-only and idempotent: it creates a function and changes no data.

begin;

create or replace function public.comp_account_by_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = public, auth, pg_temp
as $$
  -- Exact, case-insensitive. Not ILIKE: `_` and `%` are wildcards to it and ordinary characters
  -- in an email address, and this returns the account a free pass gets filed under.
  select u.id
    from auth.users u
   where lower(u.email) = lower(btrim(p_email))
     and btrim(coalesce(p_email, '')) <> ''
   order by u.created_at
   limit 1;
$$;

revoke all on function public.comp_account_by_email(text) from public;
revoke all on function public.comp_account_by_email(text) from anon;
revoke all on function public.comp_account_by_email(text) from authenticated;
grant execute on function public.comp_account_by_email(text) to service_role;

insert into public.app_schema_markers (name) values ('comp_account_lookup_v1')
  on conflict (name) do update set applied_at = now();

commit;

-- Afterwards:
--   select public.comp_account_by_email('someone@example.com');          -- a uuid, or null
--   select proacl from pg_proc where proname = 'comp_account_by_email';  -- service_role only
--   select name from public.app_schema_markers
--    where name = 'comp_account_lookup_v1';                              -- 1 row
