// The Meta Pixel's one real rule: our own staff must not be reported to the ad network.
//
// The exclusion is written TWICE — once as a regex inside the inline snippet in app/layout.tsx,
// which fires the first PageView, and once in components/MetaPixel.tsx, which fires the ones
// after a client-side navigation. Two copies that drift apart would leak the box office into
// Meta's optimiser while every comment in the codebase insisted otherwise, so this test holds
// them to the same answer instead of trusting them to stay in step.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isTrackedPath } from '@/components/MetaPixel';

const ROOT = join(import.meta.dirname ?? __dirname, '..');
const LAYOUT = readFileSync(join(ROOT, 'app', 'layout.tsx'), 'utf8');

/** The pattern the inline snippet actually ships, pulled out of the source as text. */
function snippetPattern(): RegExp {
  const m = LAYOUT.match(/new RegExp\('([^']+)'\)/);
  if (!m) throw new Error('the layout no longer guards its PageView with a RegExp');
  return new RegExp(m[1]);
}

const STAFF = [
  '/admin', '/admin/', '/admin/referrals', '/admin/scanner',
  '/gate', '/gate/x',
  // The volunteer selling desk. Runs all evening on a shared phone at an event, so reporting it
  // would be the worst audience signal we could hand an ad network.
  '/agent', '/agent/',
];
const PUBLIC = ['/', '/events', '/events/abc123/book', '/tickets/xyz', '/privacy', '/administrators'];

describe('which pages reach Meta', () => {
  it('never reports the box office or the door scanner', () => {
    for (const path of STAFF) {
      expect(isTrackedPath(path), path).toBe(false);
    }
  });

  it('reports the pages ads actually point at', () => {
    for (const path of PUBLIC) {
      expect(isTrackedPath(path), path).toBe(true);
    }
  });

  it('does not treat an unrelated path that merely starts with the same letters as staff', () => {
    // A prefix test rather than a path-segment test would have swallowed this one.
    expect(isTrackedPath('/administrators')).toBe(true);
  });

  it('agrees with the regex the inline snippet ships', () => {
    const inline = snippetPattern();
    for (const path of [...STAFF, ...PUBLIC]) {
      // The snippet SKIPS on a match; isTrackedPath returns false on the same paths.
      expect(!inline.test(path), path).toBe(isTrackedPath(path));
    }
  });

  it('treats an empty path as untracked rather than guessing', () => {
    expect(isTrackedPath('')).toBe(false);
  });
});
