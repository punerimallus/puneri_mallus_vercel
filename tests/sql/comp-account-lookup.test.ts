// comp_account_by_email, executed for real against an in-process PostgreSQL.
//
// Two claims this file has to stand up.
//
// The first is that the lookup is EXACT. It answers "which account does this free pass belong
// to", and the lookup it replaced used ilike — to which `_` and `%` are wildcards and in an
// email address they are ordinary characters. A guest typing a_b@example.com must not be handed
// the passes of axb@example.com, and `%@example.com` must not match the whole domain.
//
// The second is that nobody holding the anon key can call it. An email -> user id map is an
// account enumerator: anyone could ask /rest/v1/rpc whether an address has an account here.
// Postgres grants EXECUTE on a new function to PUBLIC, so the migration has to revoke that, and
// a revoke is exactly the kind of line that gets lost in a rewrite. Hence a test, not a review.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb, type Fixture } from './pg';

const MIGRATIONS = join(import.meta.dirname ?? __dirname, '..', '..', 'supabase', 'migrations');
const sql = () => readFileSync(join(MIGRATIONS, '20261215_comp_account_lookup.sql'), 'utf8');

/** Accounts live in auth.users, which Supabase owns and the test baseline does not ship. */
const AUTH_USERS = `
  create table if not exists auth.users (
    id uuid primary key default gen_random_uuid(),
    email text,
    created_at timestamptz not null default now()
  );
`;

const add = (f: Fixture, email: string, createdAt = '2026-01-01T00:00:00Z') =>
  f.val<string>(`insert into auth.users (email, created_at) values ($1, $2) returning id`, [email, createdAt]);

const lookup = (f: Fixture, email: string | null) =>
  f.val<string | null>(`select public.comp_account_by_email($1)`, [email]);

let f: Fixture;

beforeAll(async () => {
  f = await freshDb();
  await f.db.exec(AUTH_USERS);
  await f.db.exec(sql());
}, 120_000);

afterAll(async () => { await f?.close(); });

describe('the migration applies', () => {
  it('creates the function', async () => {
    const found = await f.val<number>(
      `select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'comp_account_by_email'`,
    );
    expect(found).toBe(1);
  });

  it('records that it ran, so a database can be asked whether it has this', async () => {
    const marker = await f.val<number>(
      `select count(*)::int from public.app_schema_markers where name = 'comp_account_lookup_v1'`,
    );
    expect(marker).toBe(1);
  });

  it('is safe to run twice', async () => {
    await expect(f.db.exec(sql())).resolves.toBeTruthy();
    const marker = await f.val<number>(
      `select count(*)::int from public.app_schema_markers where name = 'comp_account_lookup_v1'`,
    );
    expect(marker).toBe(1);
  });
});

describe('finding an account by the address it signs in with', () => {
  it('finds one by its exact address', async () => {
    const id = await add(f, 'asha.nair@example.com');
    expect(await lookup(f, 'asha.nair@example.com')).toBe(id);
  });

  it('ignores case and surrounding space, because people type both', async () => {
    const id = await add(f, 'Ravi.Menon@Example.com');
    expect(await lookup(f, 'ravi.menon@example.com')).toBe(id);
    expect(await lookup(f, '  RAVI.MENON@EXAMPLE.COM  ')).toBe(id);
  });

  it('returns nothing for an address with no account', async () => {
    expect(await lookup(f, 'nobody@example.com')).toBeNull();
  });

  it('returns nothing for an empty address rather than the first account on the database', async () => {
    // A comp issued with the email field left blank must link to nobody. Answering with whoever
    // signed up first would hand a stranger's account somebody else's passes.
    expect(await lookup(f, '')).toBeNull();
    expect(await lookup(f, '   ')).toBeNull();
    expect(await lookup(f, null)).toBeNull();
  });
});

describe('it is a match, not a pattern', () => {
  it('treats an underscore as an underscore', async () => {
    // The decoy is inserted FIRST and so is the older row. That ordering is the whole test:
    // under ilike, `a_b@example.com` matches both addresses and `order by created_at limit 1`
    // then hands back the decoy. With the decoy inserted second the query returns the right
    // answer for the wrong reason and the test passes against a broken function — which is
    // what it did until a deliberately broken copy of the migration was run against it.
    await add(f, 'axb@example.com', '2026-04-01T00:00:00Z');
    const real = await add(f, 'a_b@example.com', '2026-05-01T00:00:00Z');
    expect(await lookup(f, 'a_b@example.com')).toBe(real);
  });

  it('treats a percent sign as a percent sign', async () => {
    await add(f, 'someone@example.net');
    expect(await lookup(f, '%@example.net')).toBeNull();
    expect(await lookup(f, '%')).toBeNull();
  });
});

describe('two accounts under one address', () => {
  it('answers with the older one, every time', async () => {
    // auth.users does not guarantee one row per address. Without an order this returned
    // whichever row the planner reached first, so the same comp could file itself against a
    // different account on a retry.
    const older = await add(f, 'twice@example.com', '2026-02-01T00:00:00Z');
    await add(f, 'twice@example.com', '2026-03-01T00:00:00Z');
    for (let i = 0; i < 3; i++) expect(await lookup(f, 'twice@example.com')).toBe(older);
  });
});

describe('it is not part of the public API', () => {
  const canRun = (role: string) =>
    f.val<boolean>(`select has_function_privilege($1, 'public.comp_account_by_email(text)', 'EXECUTE')`, [role]);

  it('cannot be called with the anon key', async () => {
    // This is the one that matters: the anon key ships inside the browser bundle.
    expect(await canRun('anon')).toBe(false);
  });

  it('cannot be called by a signed-in user either', async () => {
    // Being logged in is not permission to ask whether somebody else has an account here.
    expect(await canRun('authenticated')).toBe(false);
  });

  it('can be called by the server', async () => {
    expect(await canRun('service_role')).toBe(true);
  });

  it('is not left callable by PUBLIC, which is how it would be granted by default', async () => {
    const acl = await f.val<string | null>(
      `select array_to_string(p.proacl, ' ') from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'comp_account_by_email'`,
    );
    // An ACL entry with no grantee before the '=' is PUBLIC.
    expect(acl ?? '').not.toMatch(/(^|[ {])=/);
  });
});
