import { beforeEach, describe, expect, it, vi } from 'vitest';

let sessionUser: { id: string; email: string } | null = null;
let adminEmails: string[] = [];

vi.mock('next/headers', () => ({
  cookies: async () => ({ getAll: () => [], set: () => undefined }),
}));

/**
 * `ilike` the way PostgreSQL really means it: a PATTERN match, in which `_` stands for any one
 * character and `%` for any run of them.
 *
 * The previous fake compared lower-cased strings, which is what we WANTED ilike to mean — so it
 * could never have caught an address matching the admin list as a pattern. The admin list is
 * the last thing that should be tested against a kinder database than the real one.
 */
const ilikeMatch = (pattern: string, value: string) => {
  const rx = [...pattern]
    .map((ch) => (ch === '%' ? '.*' : ch === '_' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${rx}$`, 'i').test(value);
};

vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: { getUser: async () => ({ data: { user: sessionUser } }) },
    from: () => ({
      select: () => ({
        ilike: (_col: string, email: string) => ({
          limit: async () => ({ data: adminEmails.filter((a) => ilikeMatch(email, a)).map((email) => ({ email })) }),
        }),
      }),
    }),
  }),
}));

import { requireAdmin } from '@/lib/admin';

describe('requireAdmin', () => {
  beforeEach(() => {
    sessionUser = null;
    adminEmails = ['boss@punerimallus.com'];
  });

  it('401 when nobody is logged in', async () => {
    const res = await requireAdmin();
    expect(res?.status).toBe(401);
  });

  it('403 when logged in but not an admin', async () => {
    sessionUser = { id: 'u1', email: 'customer@example.com' };
    const res = await requireAdmin();
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({ error: 'Admin access required.' });
  });

  it('lets an admin through (null), matching the email case-insensitively', async () => {
    sessionUser = { id: 'u2', email: 'Boss@PuneriMallus.com' };
    expect(await requireAdmin()).toBeNull();
  });

  it('a phone-login placeholder account is never an admin', async () => {
    sessionUser = { id: 'u3', email: '919876543210@punerimallus.com' };
    expect((await requireAdmin())?.status).toBe(403);
  });

  // The admin list is matched with `.ilike`, so the address of whoever is signing in is a
  // PATTERN. `_` is legal in an email and matches any single character, which made a near-miss
  // address a way onto the admin list. `%` matched the whole list at once.
  it('refuses an address that only matches the admin list as a pattern', async () => {
    adminEmails = ['bossman@punerimallus.com'];
    sessionUser = { id: 'u4', email: 'boss_an@punerimallus.com' };
    expect((await requireAdmin())?.status).toBe(403);
  });

  it('refuses a wildcard address that would otherwise match every admin', async () => {
    adminEmails = ['boss@punerimallus.com', 'second@punerimallus.com'];
    for (const email of ['%@punerimallus.com', '%', '%@%']) {
      sessionUser = { id: 'u5', email };
      expect((await requireAdmin())?.status).toBe(403);
    }
  });

  it('still lets the real admin through when the list holds an underscore', async () => {
    adminEmails = ['event_lead@punerimallus.com'];
    sessionUser = { id: 'u6', email: 'Event_Lead@PuneriMallus.com' };
    expect(await requireAdmin()).toBeNull();
  });
});
